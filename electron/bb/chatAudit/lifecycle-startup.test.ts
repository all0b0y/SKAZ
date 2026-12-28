// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { BbBootstrap } from '../bootstrap';
import { BB_VERSION } from '../../../electron/bbRuntimePolicy';
import { createBbActivity } from '../activity';
import { fake } from './fakes';

it('waits for a library-change notification when the backend already reported an unavailable library', async () => {
  vi.useFakeTimers();
  const handle = { baseUrl: '', dataDir: '/synthetic', packageRoot: '', token: '', version: BB_VERSION,
    groupPid: 1, hostId: 'host', signal: new AbortController().signal };
  const startRuntime = vi.fn(async () => handle);
  const readLibrary = vi.fn(async () => ({ state: 'unavailable' }));
  const bootstrap = new BbBootstrap({ startRuntime, currentRuntime: () => handle, readLibrary,
    documentsPath: '/synthetic', pluginPath: '/synthetic', activity: createBbActivity(),
    makeClient: async () => fake({ hosts: { list: async () => [{ id: 'host', status: 'connected' }] }, close: () => undefined }) });
  try {
    const waiting = bootstrap.whenReady(20_000);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await waiting).toBeUndefined();
    expect(readLibrary.mock.calls.length).toBeLessThanOrEqual(5);
  } finally { await bootstrap.stop(); vi.useRealTimers(); }
});
