import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import type { BridgeRequest, JsonResponse } from '../frontend/src/api/bridge';
import { CHANNELS } from './channels';
import { validateBridgeRequest } from './ipcPolicy';

const tag = '"' + 'a7'.repeat(32) + '"';
const graph = { method: 'GET', path: '/kb/graph', query: { view: 'compact', folder_id: 'folder' } } as const;

it('only accepts a single quoted graph digest for a graph read', () => {
  expect(validateBridgeRequest({ ...graph, graphTag: tag })).toBeNull();
  for (const graphTag of ['*', null, [tag], 'W/' + tag, tag.slice(1, -1), tag + ', ' + tag, tag + '\r\nX-Extra: a']) {
    expect(validateBridgeRequest({ ...graph, graphTag })).toMatch(/Invalid graph/);
  }
  expect(validateBridgeRequest({ ...graph, path: '/kb/library', graphTag: tag })).toMatch(/Invalid graph/);
  expect(validateBridgeRequest({ ...graph, method: 'POST', graphTag: tag })).not.toBeNull();
  expect(validateBridgeRequest({ ...graph, deckTag: tag })).toMatch(/Invalid deck/);
});

type Handler = (event: unknown, request: BridgeRequest) => Promise<JsonResponse<unknown>>;
afterEach(() => {
  vi.unstubAllGlobals();
  vi.doUnmock('electron');
  vi.restoreAllMocks();
});

it('carries only the graph validator and accepts a matching conditional 304 without parsing a body', async () => {
  const handlers = new Map<string, Handler>();
  vi.doMock('electron', () => ({
    app: { getPath: tmpdir },
    ipcMain: { handle: (key: string, handler: Handler) => handlers.set(key, handler) },
  }));
  const { BackendManager } = await import('./backend');
  const { registerIpc } = await import('./ipc');
  const manager = new BackendManager({ repoRoot: tmpdir(), dataDir: tmpdir(), onStatus: vi.fn() });
  const token = randomUUID();
  vi.spyOn(manager, 'getHandle').mockReturnValue({ port: 5432, token });
  registerIpc(manager, () => 1);
  const handle = handlers.get(CHANNELS.request);
  if (!handle) {throw new Error('Missing request handler');}
  const sender = { sender: { id: 1 }, senderFrame: { parent: null } };
  const data = { ids: [], titles: [], kinds: [], folders: [], hubs: [], edges: [] };
  const fetchMock = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json(data, { headers: { ETag: tag, 'X-Extra': 'ignored' } }))
    .mockResolvedValueOnce(new Response(null, { status: 304, headers: { ETag: tag } }))
    .mockResolvedValueOnce(new Response(null, { status: 304, headers: { ETag: tag.replace('a', 'b') } }))
    .mockResolvedValueOnce(new Response(null, { status: 304, headers: { ETag: tag } }))
    .mockResolvedValueOnce(Response.json(data, { headers: { ETag: 'ignored' } }))
    .mockResolvedValueOnce(Response.json({}, { headers: { ETag: tag } }));
  vi.stubGlobal('fetch', fetchMock);
  expect(await handle(sender, { ...graph, graphTag: '*' })).toMatchObject({ ok: false });
  expect(fetchMock).not.toHaveBeenCalled();
  const read = { ...graph, headers: { 'X-Extra': 'ignored' } };
  expect(await handle(sender, read)).toEqual({ ok: true, status: 200, data, graphTag: tag });
  expect(fetchMock.mock.calls[0]?.[1]?.headers).toEqual({ Authorization: 'Bearer ' + token });
  const conditional = { ...graph, graphTag: tag };
  expect(await handle(sender, conditional)).toEqual({ ok: true, status: 304, data: null, graphTag: tag });
  expect(fetchMock).toHaveBeenNthCalledWith(2, 'http://127.0.0.1:5432/kb/graph?view=compact&folder_id=folder',
    expect.objectContaining({ headers: { Authorization: 'Bearer ' + token, 'If-None-Match': tag } }));
  expect(await handle(sender, conditional)).toMatchObject({ ok: false, status: 304 });
  expect(await handle(sender, graph)).toMatchObject({ ok: false, status: 304 });
  expect(await handle(sender, graph)).toEqual({ ok: true, status: 200, data });
  expect(await handle(sender, { method: 'GET', path: '/kb/library' })).toEqual({ ok: true, status: 200, data: {} });
});
