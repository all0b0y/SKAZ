import { describe, expect, it, vi } from 'vitest';
import type { BbChatRequest, BbChatResponse } from '../../api/bbChat';
import { KbClient } from '../api/client';
import { createFakeBridge, chatWorld } from '../test/fakeBridge';
import { createChatsStore } from './chats';
import { connectBbChats } from './bbChats';
import { chatDirectory } from './bbChatDirectory';

const input = { text: 'Explain the recording', mentions: [], attachments: [], quotes: [] };
function setup(dispatch: (q: BbChatRequest) => Promise<BbChatResponse>) {
  const fake = createFakeBridge(chatWorld());
  const client = new KbClient(fake.bridge);
  const store = createChatsStore(client);
  connectBbChats(store, dispatch, client);
  return { store, fake, client };
}

describe('SDK-backed chat entry points', () => {
  it('retains the request identity through ambiguous delivery and preserves the original target', async () => {
    const requests: Array<BbChatRequest> = [];
    const { store, fake } = setup(async (request) => {
      requests.push(request);
      if (request.op === 'send') {
        return { kind: 'sent', chatId: 'c1', requestId: request.requestId, delivery: requests.length === 1 ? 'uncertain' : 'sent' };
      }
      if (request.op === 'list') { return { kind: 'list', chats: [], boundChatIds: [] }; }
      return { kind: 'legacy', chatId: 'c1' };
    });
    const options = { expectedTarget: { engine: 'hermes' as const, model: 'local', effort: null } };
    expect((await store.getState().send(input, {}, options)).ok).toBe(false);
    expect((await store.getState().send(input, {}, options)).ok).toBe(true);
    const [first, second] = requests.filter((entry) => entry.op === 'send');
    expect(first?.requestId).toBeTruthy();
    expect(second?.requestId).toBe(first?.requestId);
    expect(first?.providerId).toBe('acp-hermes-agent');
    expect(fake.requestMock.mock.calls.some(([q]) => q.method === 'POST')).toBe(false);
  });

  it('reads an old conversation and prevents sending or retrying it on either runtime', async () => {
    const dispatch = vi.fn(async (q: BbChatRequest): Promise<BbChatResponse> => ({ kind: 'legacy', chatId: 'chatId' in q ? String(q.chatId) : '' }));
    const { store, fake } = setup(dispatch);
    const id = fake.world.chats[0]!.id;
    await store.getState().load(id);
    expect(store.getState().chats[id]?.bbSource).toBe('legacy');
    expect(await store.getState().send(input, {}, { draftChatId: id })).toMatchObject({ ok: false, error: expect.stringMatching(/read-only/u) });
    expect((await store.getState().regenerate(id, 'answer')).ok).toBe(false);
    expect(dispatch.mock.calls.map(([q]) => q.op)).toEqual(['snapshot']);
    expect(fake.requestMock.mock.calls.every(([q]) => q.method === 'GET')).toBe(true);
  });

  it('keeps only native metadata for bound chats and omits archived bindings from search', async () => {
    const { client, fake } = setup(async () => ({ kind: 'done' }));
    const original = fake.world.chats[0]!;
    const archived = { ...original, id: 'archived' };
    const projected = { ...original, title: 'From the SDK' };
    fake.requestMock.mockResolvedValue({ ok: true, status: 200, data: [original, archived] });
    const rows = await chatDirectory(client, async () => ({ kind: 'list', chats: [projected], boundChatIds: [original.id, archived.id] }), { limit: 20 });
    expect(rows.map((row) => row.title)).toEqual(['From the SDK']);
  });
});
