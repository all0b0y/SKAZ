// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { BbBootstrap, workspaceFor } from './bootstrap';
import type { BbClient } from './client';
import { createBbActivity } from './activity';
import { BB_VERSION } from '../bbRuntimePolicy';

const cleanup: Array<string> = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const root of cleanup.splice(0)) { await rm(root, { recursive: true, force: true }); }
});

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'skaz-bb-workspace-test-'));
  cleanup.push(root);
  const documents = path.join(root, 'Documents');
  const data = path.join(root, 'private');
  const library = path.join(root, 'Library');
  for (const dir of [documents, data, library]) { await mkdir(dir, { mode: 0o700 }); }
  return { documents, data, library };
}

describe('bb library workspace', () => {
  it('reserves the main Documents workspace for the first durable library identity and reuses it', async () => {
    const { documents, data, library } = await fixture();
    const old = { id: 'lib-original', root: library };
    const first = await workspaceFor(old, documents, data);
    expect(path.basename(first)).toBe('Agent Workspace');
    expect(await readFile(path.join(data, 'skaz-primary-library'), 'utf8')).toBe('lib-original\n');
    const next = await workspaceFor({ id: 'lib-recreated', root: library }, documents, data);
    expect(path.dirname(next)).toBe(path.dirname(first));
    expect(next).not.toBe(first);
    expect(await workspaceFor(old, documents, data)).toBe(first);
  });

  it('rejects a workspace that aliases a library or is already a symlink', async () => {
    const { documents, data, library } = await fixture();
    await expect(workspaceFor({ id: 'lib-original', root: documents }, documents, data)).rejects.toThrow(/overlaps/);
    await symlink(library, path.join(documents, 'Agent Workspace'), 'dir');
    await expect(workspaceFor({ id: 'lib-original', root: library }, documents, data)).rejects.toThrow(/canonical/);
  });
});


async function lifecycle(options: { idleStopMs?: number; lazyStart?: boolean; onScreen?: () => boolean;
  readLibrary?: () => Promise<{ state: string; root?: string; library_id?: string } | undefined> } = {}) {
  const { documents, data, library } = await fixture();
  const plugin = path.join(path.dirname(data), 'plugin');
  await mkdir(plugin);
  await writeFile(path.join(plugin, 'package.json'), JSON.stringify({ name: 'bb-plugin-skaz', version: '1.0.0' }));
  const source = `path:${await (await import('node:fs/promises')).realpath(plugin)}`;
  const disabled: Array<string> = [];
  let projects: Array<unknown> = [];
  const plugins = [
    { id: 'skaz', source, version: '1.0.0', status: 'running' },
    { id: 'bulk-reply', source: 'x', version: '1', status: 'running' },
    { id: 'provider-codex', source: 'x', version: '1', status: 'running' },
  ];
  // oxlint-disable-next-line typescript/no-unsafe-return -- a partial SDK fake
  const client = (): BbClient => Object.assign(Object.create(null), {
    close() { /* nothing to release */ },
    hosts: { list: async () => [{ id: 'host', status: 'connected' }] },
    plugins: {
      list: async () => ({ plugins }),
      getSettings: async () => ({ values: { memoryEnabled: false } }),
      disable: async ({ pluginId }: { pluginId: string }) => { disabled.push(pluginId); return plugins[0]; },
    },
    projects: {
      list: async () => projects,
      create: async ({ name, source: where }: { name: string; source: unknown }) => {
        projects = [{ id: 'project', name, sources: [where] }];
        return projects[0];
      },
      get: async () => projects[0],
    },
  });
  const handles: Array<{ signal: AbortSignal; abort(): void }> = [];
  let live: ReturnType<typeof makeHandle> | undefined;
  function makeHandle() {
    const controller = new AbortController();
    const handle = { baseUrl: '', dataDir: data, packageRoot: '', token: '', version: BB_VERSION, groupPid: 1, hostId: 'host',
      signal: controller.signal };
    handles.push({ signal: controller.signal, abort: () => controller.abort() });
    return handle;
  }
  const startRuntime = vi.fn(async () => { live = makeHandle(); return live; });
  const stopRuntime = vi.fn(async () => { live = undefined; });
  const timings: Array<{ metric: string; ms: number }> = [];
  const activity = createBbActivity();
  const bootstrap = new BbBootstrap({
    startRuntime, stopRuntime, currentRuntime: () => live,
    readLibrary: async () => ({ state: 'ready', root: library, library_id: 'lib' }),
    documentsPath: documents, pluginPath: plugin, makeClient: async () => client(), activity,
    onTiming: items => { timings.push(...items); }, ...options,
  });
  return { bootstrap, startRuntime, stopRuntime, activity, disabled, timings };
}

const clock = () => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] }); };

describe('bb lifecycle', () => {

  it('stops its retry tick once connected and records the cold start', async () => {
    clock();
    const { bootstrap, timings, disabled } = await lifecycle();
    bootstrap.start();
    await bootstrap.refresh();
    expect(bootstrap.getStatus().phase).toBe('ready');
    expect(vi.getTimerCount()).toBe(0);
    expect(timings.map(item => item.metric)).toEqual(['P37']);
    expect(disabled).toEqual(['bulk-reply']);
    await bootstrap.stop();
  });

  it('stops after the idle time, starts again on demand and keeps running while busy', async () => {
    clock();
    const { bootstrap, startRuntime, stopRuntime, activity } = await lifecycle({ idleStopMs: 1000 });
    let busy = true;
    activity.addBusy(() => busy);
    bootstrap.start();
    await bootstrap.refresh();
    await vi.advanceTimersByTimeAsync(1500);
    expect(stopRuntime).not.toHaveBeenCalled();
    busy = false;
    await vi.advanceTimersByTimeAsync(61_000);
    expect(stopRuntime).toHaveBeenCalledTimes(1);
    expect(bootstrap.getSession()).toBeUndefined();
    expect(bootstrap.getStatus().phase).toBe('waiting');
    expect(vi.getTimerCount()).toBe(0);
    const ready = bootstrap.whenReady(20_000);
    await vi.advanceTimersByTimeAsync(0);
    expect((await ready)?.libraryId).toBe('lib');
    expect(startRuntime).toHaveBeenCalledTimes(2);
    expect(activity.takeResumed()).toBe(true);
    await bootstrap.stop();
  });

  it('stays ready while the window is on screen, then stops a full idle time after it is hidden', async () => {
    clock();
    let shown = true;
    const { bootstrap, stopRuntime, activity } = await lifecycle({ idleStopMs: 1000, onScreen: () => shown });
    bootstrap.start();
    await bootstrap.refresh();
    await vi.advanceTimersByTimeAsync(10_500);
    expect(stopRuntime).not.toHaveBeenCalled();
    shown = false;
    activity.touch('hidden');
    await vi.advanceTimersByTimeAsync(900);
    expect(stopRuntime).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(stopRuntime).toHaveBeenCalledTimes(1);
    await bootstrap.stop();
  });

  it('starts again when the window comes back, but never before its first start', async () => {
    clock();
    let shown = false;
    const { bootstrap, startRuntime, stopRuntime } = await lifecycle({ idleStopMs: 1000, onScreen: () => shown });
    bootstrap.wake();
    await vi.advanceTimersByTimeAsync(0);
    expect(startRuntime).not.toHaveBeenCalled();
    bootstrap.start();
    await bootstrap.refresh();
    bootstrap.wake();
    await vi.advanceTimersByTimeAsync(1100);
    expect(startRuntime).toHaveBeenCalledTimes(1);
    expect(stopRuntime).toHaveBeenCalledTimes(1);
    shown = true;
    bootstrap.wake();
    await vi.advanceTimersByTimeAsync(0);
    await bootstrap.refresh();
    expect(startRuntime).toHaveBeenCalledTimes(2);
    expect(bootstrap.getSession()?.libraryId).toBe('lib');
    await bootstrap.stop();
  });

  it('does not start until asked when started lazily', async () => {
    clock();
    const { bootstrap, startRuntime } = await lifecycle({ lazyStart: true });
    bootstrap.start();
    await bootstrap.refresh();
    expect(startRuntime).not.toHaveBeenCalled();
    await bootstrap.ensureStarted();
    expect(startRuntime).toHaveBeenCalledTimes(1);
    expect(bootstrap.getStatus().phase).toBe('ready');
    await bootstrap.stop();
  });
});

it('CH-27 replaces a running session on explicit restart, then idles and resumes on demand', async () => {
  clock();
  const { bootstrap, startRuntime, stopRuntime } = await lifecycle({ idleStopMs: 130_000 });
  bootstrap.start();
  await bootstrap.refresh();
  const old = bootstrap.getSession();
  await bootstrap.restartRuntime();
  await vi.advanceTimersByTimeAsync(120_000);
  expect(bootstrap.getStatus().phase).toBe('ready');
  expect(bootstrap.getSession()).not.toBe(old);
  expect(startRuntime).toHaveBeenCalledTimes(2);
  expect(stopRuntime).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(11_000);
  expect(bootstrap.getSession()).toBeUndefined();
  await bootstrap.ensureStarted();
  expect(startRuntime).toHaveBeenCalledTimes(3);
  await bootstrap.stop();
});

it('CH-27 retries a previous launcher in shutdown and releases readiness deadlines after 15-minute idle', async () => {
  clock();
  const { bootstrap, startRuntime, activity } = await lifecycle({ idleStopMs: 900_000 });
  startRuntime.mockRejectedValueOnce(new Error('A launcher is already running for the private bb profile'));
  bootstrap.start();
  await bootstrap.refresh();
  expect(bootstrap.getStatus().phase).toBe('failed');
  await vi.advanceTimersByTimeAsync(2000);
  await bootstrap.refresh();
  expect(bootstrap.getStatus().phase).toBe('ready');
  expect(startRuntime).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(900_000);
  expect(bootstrap.getSession()).toBeUndefined();
  const ready = bootstrap.whenReady(20_000);
  await vi.advanceTimersByTimeAsync(0);
  expect((await ready)?.libraryId).toBe('lib');
  expect(activity.takeResumed()).toBe(true);
  await bootstrap.stop();
  expect(vi.getTimerCount()).toBe(0);
});

it('holds a first read through a failed start until the agent runtime is connected', async () => {
  clock();
  const { bootstrap, startRuntime } = await lifecycle();
  startRuntime.mockRejectedValueOnce(new Error('A launcher is already running for the private bb profile'));
  bootstrap.start();
  const context = bootstrap.whenConnected(30_000);
  await vi.advanceTimersByTimeAsync(0);
  expect(bootstrap.getProviderContext()).toBeUndefined();
  await vi.waitFor(async () => {
    await vi.advanceTimersByTimeAsync(500);
    expect(bootstrap.getProviderContext()).toBeDefined();
  });
  expect(await context).toMatchObject({ hostId: 'host', projectId: 'project' });
  // One failed start and one retry, not a new process on every poll.
  expect(startRuntime).toHaveBeenCalledTimes(2);
  await bootstrap.stop();
  expect(vi.getTimerCount()).toBe(0);
});

it('serves agents before a library is chosen and gives up after the budget', async () => {
  clock();
  const { bootstrap } = await lifecycle({ readLibrary: async () => ({ state: 'not_connected' }) });
  bootstrap.start();
  expect(await bootstrap.whenConnected(30_000)).toMatchObject({ hostId: 'host', projectId: undefined });
  await bootstrap.stop();

  const broken = await lifecycle();
  broken.startRuntime.mockRejectedValue(new Error('No launcher'));
  broken.bootstrap.start();
  let settled = false;
  const reply = broken.bootstrap.whenConnected(30_000).finally(() => { settled = true; });
  await vi.advanceTimersByTimeAsync(29_000);
  expect(settled).toBe(false);
  await vi.advanceTimersByTimeAsync(1500);
  expect(await reply).toBeUndefined();
  await broken.bootstrap.stop();
});
