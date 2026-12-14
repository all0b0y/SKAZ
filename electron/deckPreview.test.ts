import { tmpdir } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import type { BridgeRequest, JsonResponse } from '../frontend/src/api/bridge';
import { CHANNELS } from './channels';

type RequestHandler = (event: unknown, request: BridgeRequest) => Promise<JsonResponse<unknown>>;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.doUnmock('electron');
  vi.restoreAllMocks();
});

it('[feature:wiki.deck] carries only the approved preview and created page through the Electron handler', async () => {
  const handlers = new Map<string, RequestHandler>();
  vi.doMock('electron', () => ({
    app: { getPath: tmpdir },
    ipcMain: { handle: (key: string, handler: RequestHandler) => handlers.set(key, handler) },
  }));
  const { BackendManager } = await import('./backend');
  const { registerIpc } = await import('./ipc');
  const manager = new BackendManager({ repoRoot: tmpdir(), dataDir: tmpdir(), onStatus: vi.fn() });
  vi.spyOn(manager, 'getHandle').mockReturnValue({ port: 5432, token: 'test-token' });
  registerIpc(manager, () => 1);
  const handler = handlers.get(CHANNELS.request)!;
  const sender = { sender: { id: 1 }, senderFrame: { parent: null } };
  const path = '/kb/study/decks';
  const body = { sources: ['pg-1'], kind: 'qa', count: null };
  const tag = '"' + '3f'.repeat(32) + '"';
  const page = 'pg-abc123def456';
  const fetchMock = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ cards: [] }, { headers: { ETag: tag, 'X-Private': 'hidden' } }))
    .mockResolvedValueOnce(Response.json({ id: 'job' }, { status: 202, headers: { Location: path + '/' + page } }))
    .mockResolvedValueOnce(Response.json({}, { headers: { Location: 'https://example.org' + path + '/' + page } }));
  vi.stubGlobal('fetch', fetchMock);
  const preview = await handler(sender, { method: 'POST', path: path + '/preview', body });
  expect(preview).toEqual({ ok: true, status: 200, data: { cards: [] }, deckTag: tag });
  if (!preview.ok) { throw new Error(preview.detail); }
  const request: BridgeRequest = { method: 'POST', path, body, deckTag: preview.deckTag };
  expect(await handler(sender, request)).toEqual({ ok: true, status: 202, data: { id: 'job' }, deckPageId: page });
  expect(fetchMock).toHaveBeenNthCalledWith(2, 'http://127.0.0.1:5432' + path, expect.objectContaining({
    headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json', 'If-Match': tag },
    body: JSON.stringify(body),
  }));
  expect(await handler(sender, request)).toEqual({ ok: true, status: 200, data: {} });
  expect(await handler(sender, { ...request, deckTag: '*' })).toMatchObject({ ok: false });
  expect(fetchMock).toHaveBeenCalledTimes(3);
});
