import { expect, it, vi } from 'vitest';
import type { BbCapabilityResponse } from '../../frontend/src/api/bbCapabilities';
import type { BridgeApi } from '../../frontend/src/api/bridge';
import { BbBackendError } from './backend';
import { registerBbIpc } from './ipc';

const mock = vi.hoisted(() => {
  const handlers = new Map<string, (event: unknown, input: unknown) => Promise<BbCapabilityResponse | { undoMessage: string }>>();
  const api: Pick<BridgeApi, 'bbCapability'> = {};
  return {
    handlers, api,
    exposeInMainWorld(name: string, bridge: BridgeApi) {
      if (name === 'skaz') {api.bbCapability = bridge.bbCapability;}
    },
    async invoke(channel: string, input: unknown) {
      const frame = { sender: { id: 7 }, senderFrame: { parent: null } };
      try {return await handlers.get(channel)?.(frame, input);}
      catch (error) {throw new Error("Error invoking remote method '" + channel + "': " + String(error), { cause: error });}
    },
  };
});
vi.mock('electron', () => ({
  ipcMain: { handle: mock.handlers.set.bind(mock.handlers) },
  ipcRenderer: { invoke: mock.invoke },
  contextBridge: { exposeInMainWorld: mock.exposeInMainWorld },
  webUtils: {},
}));

it('passes the Undo refusal through the trusted bridge without Electron exception wrapping', async () => {
  const reason = 'The page changed after the agent edited it.';
  const capability = vi.fn().mockRejectedValueOnce(new BbBackendError(409, undefined, reason)).mockResolvedValue({ kind: 'ok' });
  registerBbIpc(() => 7, {
    warmup: vi.fn(), exportItems: vi.fn(), watch: vi.fn(), status: vi.fn(), chat: vi.fn(), provider: vi.fn(), capability,
  });
  vi.stubGlobal('process', { ...process, getSystemVersion: () => '15.0' });
  try { await import('../preload'); } finally { vi.unstubAllGlobals(); }
  const action = { op: 'product.undo', chatId: 'chat', interactionId: 'change' } as const;
  await expect(mock.api.bbCapability?.(action)).rejects.toMatchObject({ message: reason });
  await expect(mock.api.bbCapability?.(action)).resolves.toEqual({ kind: 'ok' });
});
