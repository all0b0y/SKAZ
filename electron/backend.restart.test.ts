import { EventEmitter } from 'node:events';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type ChildProcessModule from 'node:child_process';

class FakeChild extends EventEmitter {
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  exitCode: number | null = null;
  kill = vi.fn(() => true);
}
const children: Array<FakeChild> = [];
const spawnEnvs: Array<Record<string, string | undefined>> = [];

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcessModule>();
  const spawn = vi.fn((_command: string, _args: Array<string>, options: { env?: Record<string, string | undefined> }) => {
    spawnEnvs.push(options.env ?? {});
    const child = new FakeChild();
    children.push(child);
    return child;
  });
  return { ...actual, default: { ...actual, spawn }, spawn };
});
vi.mock('electron', () => ({ app: { isPackaged: false, getVersion: () => '9.8.7', getPath: (name: string) => `/tmp/skaz-restart-test/${name}` } }));
vi.mock('./shellPath', () => ({ agentSearchPath: async () => '/usr/bin', readLoginShellPath: async () => null }));
const programs = vi.hoisted(() => ({ kept: [] as Array<{ profile: string; children: number }> }));
vi.mock('./bb/usedPrograms', () => ({
  keepUsedPrograms: async (profile: string) => { programs.kept.push({ profile, children: children.length }); },
}));
vi.mock('./logFile', () => ({
  AppLog: class {
    directory = '/tmp/skaz-restart-test/logs';
    write(): void {}
    writeBackendChunk(): void {}
    read(): string { return ''; }
  },
}));

afterEach(() => {
  children.length = 0;
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('BackendManager checkout provenance', () => {
  it.each([false, true])('pins development imports without passing a shell PYTHONPATH to packaged code (packaged=%s)', async (packaged) => {
    const { app } = await import('electron');
    const { BackendManager } = await import('./backend');
    Object.assign(app, { isPackaged: packaged });
    vi.stubEnv('PYTHONPATH', '/a-different-checkout/src');
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ status: 'ok' }) })));
    const manager = new BackendManager({ repoRoot: '/release-checkout', dataDir: '/tmp/skaz-restart-test' });
    try {
      await manager.start();
      if (packaged) { expect(spawnEnvs.at(-1)).not.toHaveProperty('PYTHONPATH'); }
      else { expect(spawnEnvs.at(-1)?.PYTHONPATH).toBe(path.join('/release-checkout', 'backend', 'src')); }
    } finally {
      children.at(-1)?.emit('exit', 0, null);
      Object.assign(app, { isPackaged: false });
    }
  });
});

describe('BackendManager after an update', () => {
  it('knows the programs this profile already used before the server starts', async () => {
    const { BackendManager } = await import('./backend');
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ status: 'ok' }) })));
    programs.kept.length = 0;
    const manager = new BackendManager({ repoRoot: '/repo', dataDir: '/tmp/skaz-restart-test/data' });
    await manager.start();
    expect(programs.kept).toEqual([{ profile: '/tmp/skaz-restart-test', children: 0 }]);
    const stopped = manager.stop();
    children[0]!.emit('exit', 0, null);
    await stopped;
  });
});

describe('BackendManager.restart', () => {
  it('keeps desktop search in browser mode when the driver cannot start', async () => {
    const { BackendManager } = await import('./backend');
    const manager = new BackendManager({
      repoRoot: '/repo', dataDir: '/tmp/skaz-restart-test',
      createBrowserDriver: () => { throw new Error('Failed to start'); },
    });
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ status: 'ok' }) })));
    await manager.start();
    expect(manager.getStatus().phase).toBe('ready');
    expect(spawnEnvs.at(-1)?.SKAZ_BROWSER_BRIDGE).toBe('unavailable');
    const stopped = manager.stop();
    children[0]!.emit('exit', 0, null);
    await stopped;
  });

  it('retires the private browser together with its backend, including failures and quit', async () => {
    const { BackendManager } = await import('./backend');
    const close = vi.fn();
    const manager = new BackendManager({
      repoRoot: '/repo', dataDir: '/tmp/skaz-restart-test',
      createBrowserDriver: () => ({ request: vi.fn(), close }),
    });
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ status: 'ok' }) })));
    const first = await manager.start();
    const firstSecret = spawnEnvs.at(-1)?.SKAZ_BROWSER_BRIDGE;
    expect(firstSecret).toMatch(/^\d+:[\da-f]{64}$/);
    expect(firstSecret).not.toContain(first.token);
    children[0]!.emit('exit', 1, null);
    expect(close).toHaveBeenCalledTimes(1);
    expect(await manager.restart()).toBe(true);
    await vi.waitFor(() => expect(manager.getStatus().phase).toBe('ready'));
    expect(spawnEnvs.at(-1)?.SKAZ_BROWSER_BRIDGE).not.toBe(firstSecret);
    const stopped = manager.stop();
    children[1]!.emit('exit', 0, null);
    await stopped;
    expect(close).toHaveBeenCalledTimes(2);
  });

  it('retries a failed start, and a replaced process exiting late cannot flip it back to an error', async () => {
    const { BackendManager } = await import('./backend');
    interface HealthResponse { ok: boolean; json: () => Promise<{ status: string }> }
    const health = vi.fn(async (): Promise<HealthResponse> => { throw new Error('connection refused'); });
    vi.stubGlobal('fetch', health);
    const manager = new BackendManager({ repoRoot: '/repo', dataDir: '/tmp/skaz-restart-test' });
    expect(await manager.restart()).toBe(false);

    const first = manager.start().catch((error: unknown) => error);
    await vi.waitFor(() => expect(children).toHaveLength(1));
    // Settings → About reads the app's own version from here (QA A21).
    expect(spawnEnvs.at(-1)!.SKAZ_APP_VERSION).toBe('9.8.7');
    children[0]!.emit('exit', 1, null);
    await first;
    expect(manager.getStatus().phase).toBe('error');
    expect(manager.getStatus().hint).toMatch(/uv sync/);

    health.mockImplementation(async () => ({ ok: true, json: async () => ({ status: 'ok' }) }));
    expect(await manager.restart()).toBe(true);
    await vi.waitFor(() => expect(manager.getStatus().phase).toBe('ready'), { timeout: 3000 });
    expect(manager.getStatus().hint).toBeUndefined();
    expect(children).toHaveLength(2);

    children[0]!.emit('exit', null, 'SIGTERM');
    expect(manager.getStatus().phase).toBe('ready');
    expect(await manager.restart()).toBe(false);

    // QA E16: the running backend is killed — it stopped, it did not fail to start (no install hint).
    children[1]!.emit('exit', null, 'SIGKILL');
    expect(manager.getStatus()).toMatchObject({ phase: 'error', stopped: true });
    expect(manager.getStatus().hint).toBeUndefined();
  });

  it('stopping on quit reports quitting, never an error, even when the process exits on SIGTERM', async () => {
    const { BackendManager } = await import('./backend');
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ status: 'ok' }) })));
    const seen: Array<string> = [];
    const manager = new BackendManager({ repoRoot: '/repo', dataDir: '/tmp/skaz-restart-test', onStatus: (s) => seen.push(s.phase) });
    void manager.start();
    await vi.waitFor(() => expect(manager.getStatus().phase).toBe('ready'), { timeout: 3000 });
    const child = children.at(-1)!;
    child.kill.mockImplementation(() => { queueMicrotask(() => child.emit('exit', null, 'SIGTERM')); return true; });
    await manager.stop();
    expect(manager.getStatus().phase).toBe('quitting');
    expect(seen).not.toContain('error');
    expect(seen).not.toContain('stopped');
    expect(await manager.restart()).toBe(false);
  });
});
