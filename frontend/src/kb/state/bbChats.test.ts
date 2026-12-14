import { describe, expect, it, vi } from 'vitest';
import type { BbChatMessage, BbChatRequest, BbChatResponse } from '../../api/bbChat';
import type { KbMessagePart } from '../../api/kb/types.gen';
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

  it('reuses an unchanged plan across snapshots but publishes status, text, revision and removal changes', async () => {
    const chat = chatWorld().chats[0]!;
    const plan = { agent: chat.engine, updated_at: 12, sourceSeq: 3, steps: [{ text: 'Read', status: 'pending' as const }] };
    let next: import('../../api/bbPlan').AgentPlan | undefined = plan;
    const { store } = setup(async () => ({
      kind: 'snapshot', chat: { ...chat, plan: structuredClone(next) }, archived: false, source: 'bb', older: null,
    }));
    async function read() {
      await store.getState().load(chat.id);
      return store.getState().chats[chat.id]?.chat?.plan;
    }
    const original = await read();
    expect(original).toEqual(plan);
    expect(await read()).toBe(original);
    next = { ...plan, steps: [{ text: 'Read', status: 'in_progress' }] };
    expect(await read()).toEqual(next);
    next = { ...next, steps: [{ text: 'Write', status: 'in_progress' }] };
    expect(await read()).toEqual(next);
    next = { ...next, sourceSeq: 4 };
    expect(await read()).toEqual(next);
    next = undefined;
    expect(await read()).toBeUndefined();
  });

  it('streams text and tool updates into one answer across overlapping history pages', async () => {
    const chat = chatWorld().chats[0]!;
    const question: BbChatMessage = { id: 'question-a', seq: 1, role: 'user', created_at: chat.created_at,
      engine: null, model: null, state: 'done', failure: null, saved_page_id: null, input,
      parts: [{ type: 'text', text: input.text }] };
    const message = (rows: Array<[number, KbMessagePart]>, partial: boolean, state: 'streaming' | 'done'): BbChatMessage => ({
      ...question, id: 'bb-turn:turn-a', role: 'assistant', seq: rows[0]![0], input: null, state,
      parts: rows.map(([, part]) => part),
      bbAssistant: { turnId: 'turn-a', beforePartial: partial, fragments: rows.map(([seq], i) => ({
        id: `item-${seq}`, sourceSeqStart: seq, sourceSeqEnd: seq, partStart: i, partEnd: i + 1,
      })) },
    });
    const lead: KbMessagePart = { type: 'text', text: 'Opening the source.' };
    const tool = { type: 'tool' as const, name: 'skaz_get_fragment', label: 'Read fragment', call_id: 'call-1' };
    const answer: KbMessagePart = { type: 'text', text: 'The result is 42.' };
    const cursor = { anchorSeq: 3, anchorId: 'item-3' };
    let latest = message([[3, { ...tool, status: 'running' }]], true, 'streaming');
    const dispatch = vi.fn(async (q: BbChatRequest): Promise<BbChatResponse> => {
      if (q.op !== 'snapshot') { throw new Error('Expected a history read'); }
      const history = q.before ? [{ ...question, seq: 1 }, message([[2, lead]], false, 'streaming')] : [latest];
      return { kind: 'snapshot', chat: { ...chat, messages: history }, archived: false, source: 'bb', older: q.before ? null : cursor };
    });
    const { store } = setup(dispatch);
    const entry = () => store.getState().chats[chat.id];
    await store.getState().load(chat.id);
    expect(entry()?.chat?.messages).toMatchObject([{ id: 'bb-turn:turn-a', state: 'streaming' }]);
    expect((await store.getState().loadOlder?.(chat.id))?.ok).toBe(true);
    expect(entry()?.chat?.messages[1]?.parts).toEqual([lead, { ...tool, status: 'running' }]);
    latest = message([[3, { ...tool, status: 'done' }], [4, { type: 'text', text: 'The res' }]], true, 'streaming');
    await store.getState().load(chat.id);
    expect(entry()?.chat?.messages[1]?.parts).toEqual([lead, { ...tool, status: 'done' }, { type: 'text', text: 'The res' }]);
    latest = message([[3, { ...tool, status: 'done' }], [4, answer]], true, 'done');
    await store.getState().load(chat.id);
    await store.getState().load(chat.id);
    expect(entry()?.chat?.messages.map(({ id }) => id)).toEqual([question.id, 'bb-turn:turn-a']);
    expect(entry()?.chat?.messages[1]).toMatchObject({ state: 'done', parts: [lead, { ...tool, status: 'done' }, answer] });
    expect(entry()?.bbOlder).toBeNull();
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

  it('shows only stored history when BB goes offline and keeps real BB IDs out of the historical reader', async () => {
    const dispatch = vi.fn(async (_request: BbChatRequest): Promise<BbChatResponse> => ({
      kind: 'error', code: 'BB_NOT_READY', message: 'The agent service is unavailable.',
    }));
    const { client, store, fake } = setup(dispatch);
    const [old] = fake.world.chats;
    if (!old) { throw new Error('Missing stored chat fixture'); }
    old.title = 'Offline archive fixture';
    const storedReply = fake.requestMock.getMockImplementation();
    fake.requestMock.mockImplementation(async (request) => {
      if (request.path === '/kb/chats/native-placeholder') {
        return { ok: false, status: 404, detail: 'Archived chat not found.' };
      }
      if (!storedReply) { throw new Error('Missing fixture implementation'); }
      return storedReply(request);
    });

    await store.getState().loadList();
    expect(store.getState()).toMatchObject({ listLoad: 'ready', listError: null });
    expect(store.getState().list.map(({ id }) => id)).toContain(old.id);
    const catalog = await chatDirectory(client, dispatch, { limit: 1, query: old.title });
    expect(catalog.map(({ id }) => id)).toEqual([old.id]);
    await store.getState().load(old.id);
    await store.getState().load('native-placeholder');
    expect(store.getState().chats[old.id]?.bbSource).toBe('legacy');
    expect(store.getState().chats['native-placeholder']).toMatchObject({
      chat: null, load: 'error', error: 'The agent service is unavailable.',
    });
    expect(await store.getState().send(input, {}, { draftChatId: old.id })).toMatchObject({ ok: false });
    expect(dispatch.mock.calls.some(([request]) => request.op === 'send')).toBe(false);
    expect(fake.requestMock.mock.calls.every(([request]) => request.method === 'GET'
      && request.query?.legacy_only === true)).toBe(true);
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
