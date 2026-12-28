// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { BbBootstrap } from '../bootstrap';
import type { BbClient } from '../client';
import { createBbActivity } from '../activity';
import { BB_VERSION } from '../../../electron/bbRuntimePolicy';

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

async function lifecycle(options: { idleStopMs?: number; lazyStart?: boolean; onScreen?: () => boolean } = {}) {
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

import { createSignIns, signedIn } from '../deviceSignIn';
import type { SignInTask } from '../deviceSignIn';
import { chatFailure } from '../chatTimeline';
import { isBbChatRequest } from '../chatPolicy';
import { randomUUID } from 'node:crypto';

it('откладывает замену BB при смене аккаунта, пока другой агент отвечает', async () => {
  const { bootstrap, stopRuntime, activity } = await lifecycle();
  let active = true;
  const busy = vi.fn(() => active);
  activity.addBusy(busy);
  bootstrap.start();
  await bootstrap.refresh();
  try {
    const previous = bootstrap.getSession();
    expect(previous).toBeDefined();
    // The desktop onAccountsChanged callback calls this path when CODEX_HOME changes.
    const change = bootstrap.restartRuntime();
    await new Promise<void>(resolve => { setImmediate(resolve); });
    const stoppedWhileBusy = stopRuntime.mock.calls.length;
    active = false;
    activity.touch('provider');
    await change;
    expect(stoppedWhileBusy).toBe(0);
  } finally { await bootstrap.stop(); }
});

it('не принимает сохранённый API-ключ OpenCode как подтверждение браузерного входа ChatGPT', () => {
  const authList = JSON.stringify([{id:'openai', connections:[{type:'credential', method:'key'}]}]);
  expect(signedIn('acp-opencode', 'chatgpt', authList)).toBe(false);
});

it('различает ожидание, код, отмену, истечение и успешное завершение входа', () => {
  vi.useFakeTimers();
  const tasks: Array<SignInTask> = [];
  const sessions = createSignIns(task => tasks.push(task));
  try {
    const first = sessions.start('codex', 'chatgpt', false);
    expect(sessions.read('codex', first)).toEqual({ status:'starting' });
    tasks[0]?.receive('https://auth.openai.com/codex/device\n');
    tasks[0]?.receive('ABCD-0123');
    expect(sessions.read('codex', first)).toMatchObject({ status:'running', code:'ABCD-0123' });
    vi.advanceTimersByTime(900_000);
    expect(sessions.read('codex', first)).toEqual({ status:'expired' });
    const cancelled = sessions.start('acp-opencode','copilot',false);
    sessions.cancel('acp-opencode', cancelled);
    expect(tasks[1]?.signal.aborted).toBe(true);
    expect(sessions.read('acp-opencode', cancelled)).toEqual({ status:'disconnected' });
    const terminal = sessions.start('acp-hermes-agent','nous',true);
    expect(sessions.read('acp-hermes-agent', terminal)).toEqual({ status:'terminal' });
    tasks[2]?.finish(true);
    expect(sessions.read('acp-hermes-agent', terminal)).toEqual({ status:'finished' });
  } finally { sessions.close(); }
});

it('проводит граничный ID модели, который принимает публичный маршрут последнего выбора', () => {
  const model = 'openrouter/' + 'x'.repeat(182);
  expect(model.length).toBe(193);
  expect(isBbChatRequest({op:'configure',chatId:'thread',providerId:'acp-opencode',model,reasoning:null})).toBe(true);
  expect(isBbChatRequest({op:'continueWith',chatId:'thread',requestId:randomUUID(),version:'a'.repeat(64),
    providerId:'acp-opencode',model,reasoning:null,includeHistory:true})).toBe(true);
});

it('различает истёкший вход, лимит и потерю соединения по диагностике SDK', () => {
  expect(chatFailure('401 Unauthorized').kind).toBe('auth');
  expect(chatFailure('FreeUsageLimitError: 429 Too Many Requests').kind).toBe('limit');
  expect(chatFailure('connection lost').kind).toBe('network');
  expect(chatFailure('maximum context length').message).toContain('context limit');
});
