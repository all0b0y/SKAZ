// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { BbChatSend, BbLiveAssistantText } from '../../../frontend/src/api/bbChat';
import type { BbChatBinding } from '../chatBindings';
import { createProductBbChatService } from '../chatProduct';
import { createBbChatWatch } from '../chatWatch';
// @ts-expect-error The plugin is plain JavaScript.
import skazPlugin from '../../../integrations/bb-plugin-skaz/server.mjs';
import { receiptReference } from '../chatReceipts';
import { fake } from './fakes';

const binding: BbChatBinding = { chat_id: 'chat', thread_id: 'thread', project_id: 'project', host_id: 'host',
  library_id: 'library', provider_id: 'codex', scope: { kind: 'all' }, scope_revision: '1', title: 'Synthetic chat',
  archived_at_ms: null, model: 'model' };
const basic = { id: 'thread', projectId: 'project', providerId: 'codex', title: 'Synthetic chat', status: 'idle',
  pinnedAt: null, createdAt: 1, updatedAt: 2, hasPendingInteraction: false };
const scope = { kind: 'turn', turnId: 'turn' };
const frame = (type: string, seq: number, data: any) => ({ type, seq, createdAt: 10 + seq,
  scope, threadId: 'thread', data });
const input = (text: string) => ({ text, mentions: [], quotes: [], attachments: [] });

it('sends each short streaming prefix once and revalidates visible text in batches', async () => {
  vi.useFakeTimers();
  const requestId = randomUUID();
  const events = [frame('client/turn/requested', 1, { requestId: 'native', input: [receiptReference(requestId)] }),
    frame('turn/started', 2, { clientRequestId: 'native' }), frame('item/started', 3, { item: { id: 'item', type: 'agentMessage' } })];
  let receive: ((event: unknown) => void) | undefined;
  const list = vi.fn(async ({ beforeSeq, afterSeq, types, limit, order }: {
    beforeSeq?: number; afterSeq?: number; types: Array<string>; limit: number; order: string;
  }) => {
    const rows = events.filter(e => types.includes(e.type) && e.seq < (beforeSeq ?? Infinity) && e.seq > (afterSeq ?? 0));
    return (order === 'desc' ? rows.reverse() : rows).slice(0, limit);
  });
  const request = vi.fn(async (_method: string, path: string) => {
    if (path.endsWith('/bindings/chat')) { return binding; }
    if (path.endsWith('/turn-inputs')) { return { inputs: {}, withheld: [] }; }
    return new Promise(() => {});
  });
  const session = { libraryId: 'library', projectId: 'project', hostId: 'host', client: {
    subscribe({ event, callback }: { event: string; callback: (value: unknown) => void }) {
      if (event === 'thread:changed') { receive = callback; }
      return () => undefined;
    },
    threads: { get: async () => ({ ...basic, status: 'running' }), events: { list, wait: async () => null } },
  } };
  const packets: Array<BbLiveAssistantText> = [];
  const watch = createBbChatWatch(fake({ getSession: () => session }), fake({ request }), (_id, packet) => { if (packet) { packets.push(packet); } });
  try {
    await watch.watch('chat');
    await vi.advanceTimersByTimeAsync(1);
    const word = 'слово✨ word '.repeat(2);
    for (let i = 0; i < 100; i++) {
      events.push(frame('item/agentMessage/delta', 4 + i, { itemId: 'item', delta: word }));
      receive?.({ metadata: { eventTypes: ['item/agentMessage/delta'] } });
      await vi.advanceTimersByTimeAsync(200);
    }
    const characters = packets.reduce((sum, packet) => sum + packet.items.reduce((size, item) => size + item.text.length, 0), 0);
    const checks = request.mock.calls.filter(([, path]) => path.endsWith('/turn-inputs')).length;
    expect([characters, checks]).toEqual([word.length * 100, expect.any(Number)]);
  } finally { watch.stop(); vi.useRealTimers(); }
});

const at = (seq: number) => ({ sourceSeqStart: seq, sourceSeqEnd: seq, createdAt: seq * 10 });
const pause = async (ms: number) => { await new Promise(resolve => { setTimeout(resolve, ms); }); };
function setup(provider: BbChatBinding['provider_id'] = 'codex') {
  const dataDir = mkdtempSync(join(tmpdir(), 'skaz-lifecycle-synthetic-'));
  const sdkCalls: Array<{ name: string; start: number; characters?: number }> = [];
  const pythonCalls: Array<{ route: string; characters: number; start: number }> = [];
  const saved = new Map<string, ReturnType<typeof input>>();
  const latest: Array<unknown> = [];
  const stale = new Set<string>();
  const events: Array<ReturnType<typeof frame>> = [];
  let thread = { ...basic, providerId: provider as string };
  let chatBinding: BbChatBinding = { ...binding, provider_id: provider };
  let queue: Array<{ content: unknown; id?: string; threadId?: string; sendAt?: number | null; updatedAt?: number; createdAt?: number }> = [];
  const sdk = <Args extends Array<unknown>, R>(name: string, run: (...args: Args) => R) => async (...args: Args) => {
    const call: (typeof sdkCalls)[number] = { name, start: performance.now() };
    sdkCalls.push(call);
    await pause(5);
    const result = run(...args);
    call.characters = JSON.stringify(result)?.length ?? 0;
    return result;
  };
  const threads = {
    get: sdk('get', () => ({ ...thread })),
    spawn: sdk('spawn', (details: { projectId: string; title: string; input: unknown; sendAt: number }) => {
      thread = { ...basic, providerId: provider, status: 'pending', title: details.title };
      queue = [{ id: 'reserve', threadId: 'thread', content: details.input, sendAt: details.sendAt, updatedAt: 1, createdAt: 1 }];
      return { ...thread };
    }),
    update: sdk('update', ({ title }: { title: string }) => { thread.title = title; return { ...thread }; }),
    list: sdk('list', () => []), search: sdk('search', () => []),
    stop: sdk('stop', () => ({ ok: true, status: 'idle' })), retry: sdk('retry', () => ({})),
    pin: sdk('pin', () => ({})), unpin: sdk('unpin', () => ({})), markRead: sdk('markRead', () => ({})),
    defaultExecutionOptions: sdk('execution', () => ({ model: 'model', reasoningLevel: null })),
    timeline: sdk('timeline', () => ({ rows: latest, maxSeq: events.at(-1)?.seq ?? 0, timelinePage: { olderCursor: null } })),
    send: sdk('send', ({ input: content, sendAt }: { input: unknown; sendAt: number }) => {
      const held = { id: 'reserve', threadId: 'thread', content, sendAt, updatedAt: 1, createdAt: 1 };
      queue = [held];
      return { delivery: 'queued', queuedMessage: held };
    }),
    queuedMessages: { list: sdk('queue.list', () => queue),
      update: sdk('queue.update', (request: { input: unknown; sendAt: number | null }) => {
        const held = { ...queue[0], content: request.input, sendAt: request.sendAt, updatedAt: 2 };
        queue = [held];
        return held;
      }),
      send: sdk('queue.send', () => ({ delivery: 'sent' })), delete: sdk('queue.delete', () => ({ ok: true })) },
    interactions: { list: sdk('interactions', () => []) },
    events: { list: sdk('events', ({ beforeSeq, afterSeq, types, order, limit }: {
      beforeSeq?: number; afterSeq?: number; types: Array<string>; order: string; limit: number;
    }) => {
      const rows = events.filter(e => e.seq < (beforeSeq ?? Infinity) && e.seq > (afterSeq ?? 0) && types.includes(e.type));
      return (order === 'desc' ? rows.reverse() : rows).slice(0, limit);
    }) },
  };
  const session = { libraryId: 'library', hostId: 'host', projectId: 'project', workspace: dataDir, dataDir,
    client: { threads, subscribe: () => () => undefined } };
  const getSession = () => session;
  const request = vi.fn().mockImplementation(async (method: string, path: string, body?: {
    answers?: Array<{ text: string; id: string }>; known?: Array<{ id: string; stamp: string }>; request_ids?: Array<string>; input?: ReturnType<typeof input>; request_id?: string;
  }) => {
    const route = path.replace('/kb/internal/bb/', '');
    pythonCalls.push({ route, start: performance.now(), characters: body?.answers?.reduce((total, row) => total + row.text.length, 0) ?? 0 });
    await pause(5);
    if (route.startsWith('bindings/')) { return chatBinding; }
    if (route === 'bind' && method === 'POST') { chatBinding = { ...binding, ...body }; return chatBinding; }
    if (route === 'compose') { return { text: 'Synthetic composed context' }; }
    if (route === 'activate') {
      return { binding: chatBinding, port: 43_210, url: 'http://127.0.0.1:43210/kb/mcp/bb/thread',
        expires_at_ms: Date.now() + 20 * 60_000, grant: 'a'.repeat(43), dispatch_key: 'b'.repeat(43), humanizer_enabled: false };
    }
    if (route === 'check-dispatch') { return { text: 'Synthetic release check' }; }
    if (route === 'turn-inputs') { return { inputs: Object.fromEntries((body?.request_ids ?? []).map(id => [id, saved.get(id)])) }; }
    if (route === 'project-answer-parts') {
      return { answers: (body?.answers ?? []).map(({ id, text }) => ({ id, savedPageId: null, stamp: 'stamp-' + id,
        parts: [{ type: 'text', text: 'Shown: ' + text }] })), stale: (body?.known ?? []).map(({ id }) => id).filter(id => stale.has(id)) };
    }
    if (route === 'complete-turn') { return; }
    throw new Error('Unexpected product route ' + route);
  });
  const backend = { request };
  const service = createProductBbChatService({ backend, bootstrap: fake({ getSession }), journalPath: ':memory:' });
  const watch = createBbChatWatch(fake({ getSession }), backend, () => undefined);
  return { provider, service, watch, request, latest, events, saved, stale, sdkCalls, pythonCalls, dataDir,
    queue: () => queue, clearQueue() { queue = []; },
    setStatus(status: string) { thread.status = status; },
    async close() { watch.stop(); await service.close(); rmSync(dataDir, { recursive: true, force: true }); } };
}

it('counts the local calls from a warm new send, and from the next send to the same chat', async () => {
  const f = setup();
  try {
    const send: BbChatSend = { op: 'send', requestId: randomUUID(), providerId: 'codex', scope: { kind: 'all' },
      input: input('Проверь материалы / check the library'), context: {} };
    const first = await f.service.dispatch(send);
    expect(first).toMatchObject({ kind: 'sent', delivery: 'queued' });
    f.sdkCalls.length = 0;
    f.pythonCalls.length = 0;
    f.setStatus('idle');
    const next = await f.service.dispatch({ op: 'send', chatId: fake<{ chatId: string }>(first).chatId,
      requestId: randomUUID(), input: input('And next?'), context: {} });
    expect(next).toMatchObject({ kind: 'sent', delivery: 'queued' });
    // Six: whether the agent has lost its history is asked of the engine before every message (B4.10).
    expect([f.pythonCalls.length, f.sdkCalls.length]).toEqual([4, 6]);
  } finally { await f.close(); }
});

/** A long chat: every request carries its whole context, as it does in the engine. */
function longChat(f: ReturnType<typeof setup>, count: number) {
  const context = 'Слова материала / words of a source. '.repeat(500);
  for (let i = 0; i < count; i++) {
    const seq = i * 5 + 1;
    const scope = { kind: 'turn', turnId: 'turn-' + i };
    f.events.push({ ...frame('client/turn/requested', seq, { requestId: 'native-' + i, input: [receiptReference(randomUUID()), { type: 'text', text: context + i }] }), scope },
      { ...frame('turn/started', seq + 1, { clientRequestId: 'native-' + i }), scope }, { ...frame('turn/completed', seq + 3, { status: 'completed' }), scope });
  }
  return JSON.stringify(f.events).length;
}
const agents = ['codex', 'acp-hermes-agent', 'acp-opencode'] as const;
async function ask(f: ReturnType<typeof setup>, chatId?: string) {
  f.setStatus('idle');
  f.sdkCalls.length = 0;
  const sent = await f.service.dispatch({ op: 'send', requestId: randomUUID(), input: input('And next?'), context: {},
    ...(chatId ? { chatId } : { providerId: f.provider, scope: { kind: 'all' } }) });
  expect(sent).toMatchObject({ kind: 'sent' });
  const reads = f.sdkCalls.filter(call => call.name === 'events');
  return { chatId: fake<{ chatId: string }>(sent).chatId, calls: reads.length, characters: reads.reduce((sum, call) => sum + (call.characters ?? 0), 0) };
}
const composed = (f: ReturnType<typeof setup>) => fake<{ context_reset?: boolean }>(f.request.mock.calls.filter(([, path]) => String(path).endsWith('/compose')).at(-1)![2]);

it.each(agents)('reads the end of a long chat before a message to %s, not all of it', async provider => {
  const f = setup(provider);
  try {
    const { chatId } = await ask(f);
    const whole = longChat(f, 240);
    await ask(f, chatId);
    const next = await ask(f, chatId);
    expect(next.characters).toBeLessThan(whole / 20);
    expect(next.calls).toBeLessThanOrEqual(3);
    expect(composed(f)).not.toHaveProperty('context_reset');
  } finally { await f.close(); }
});

it.each(agents)('finds a compaction of %s behind many steps of helper agents', async provider => {
  const f = setup(provider);
  try {
    const { chatId } = await ask(f);
    longChat(f, 30);
    await ask(f, chatId);
    f.events.push(frame('thread/compacted', 1000, {}));
    for (let i = 0; i < 130; i++) {
      f.events.push(fake({ ...frame('client/turn/requested', 1001 + i, { requestId: 'helper-' + i, input: [{ type: 'text', text: 'Part ' + i }] }), parentToolCallId: 'tool' }));
    }
    await ask(f, chatId);
    expect(composed(f).context_reset).toBe(true);
  } finally { await f.close(); }
});

it('does not send every completed response again when one tool step changes', async () => {
  const f = setup();
  try {
    const body = 'Полная строка / full line\n'.repeat(360);
    for (let i = 0; i < 18; i++) {
      const seq = i * 6 + 1;
      const requestId = randomUUID();
      const own = { threadId: 'thread', turnId: 'turn-' + i };
      f.saved.set(requestId, input('Вопрос ' + i));
      f.events.push({ ...frame('client/turn/requested', seq, { requestId, input: [receiptReference(requestId)] }), scope: { kind: 'turn', turnId: own.turnId } },
        { ...frame('turn/started', seq + 1, { clientRequestId: requestId }), scope: { kind: 'turn', turnId: own.turnId } },
        { ...frame('turn/completed', seq + 4, { status: 'completed' }), scope: { kind: 'turn', turnId: own.turnId } });
      f.latest.push({ ...own, ...at(seq), id: 'q-' + i, kind: 'conversation', role: 'user', initiator: 'user', text: 'Вопрос ' + i },
        { ...own, ...at(seq + 3), id: 'a-' + i, kind: 'conversation', role: 'assistant', status: 'completed', text: body + i });
    }
    const route = { op: 'snapshot', chatId: 'chat' } as const;
    const opened = await f.service.dispatch(route);
    expect(opened.kind).toEqual('snapshot');
    await f.watch.watch('chat');
    await pause(20);
    f.watch.stop();
    f.setStatus('running');
    f.sdkCalls.length = 0;
    f.pythonCalls.length = 0;
    const requestId = randomUUID();
    f.saved.set(requestId, input('Current question'));
    f.events.push(frame('client/turn/requested', 112, { requestId, input: [receiptReference(requestId)] }),
      frame('turn/started', 113, { clientRequestId: requestId }));
    f.latest.push({ ...at(112), id: 'current', threadId: 'thread', turnId: 'turn', kind: 'conversation',
      role: 'user', initiator: 'user', text: 'Current question' });
    f.events.push(frame('item/completed', 114, { item: { id: 'lookup', type: 'tool' } }));
    f.latest.push({ ...at(114), id: 'lookup', threadId: 'thread', turnId: 'turn', kind: 'work', operationKind: 'tool',
      title: 'Read material', status: 'completed' });
    const texts = (page: typeof opened) => page.kind !== 'snapshot' ? [] : page.chat.messages.flatMap(message =>
      message.role === 'assistant' && message.state === 'done' ? message.parts.flatMap(part => part.type === 'text' ? [part.text] : []) : []);
    const changed = await f.service.dispatch(route);
    expect(changed.kind).toEqual('snapshot');
    expect(f.pythonCalls.reduce((sum, call) => sum + call.characters, 0)).toBe(0);
    expect(texts(changed)).toEqual(texts(opened));
    expect(texts(changed)).toHaveLength(18);
    expect(texts(changed).every(text => text.startsWith('Shown: '))).toBe(true);
    // Источник двух ответов изменился: заново уходят только они.
    const projected = f.request.mock.calls.filter(([, path]) => String(path).endsWith('/project-answer-parts'));
    const sent = projected.flatMap(([, , body]) => fake<{ answers?: Array<{ id: string }> }>(body).answers ?? []).slice(0, 18).map(({ id }) => id);
    for (const id of sent.slice(3, 5)) { f.stale.add(id); }
    f.pythonCalls.length = 0;
    const again = await f.service.dispatch(route);
    expect(texts(again)).toEqual(texts(opened));
    expect(f.pythonCalls.reduce((sum, call) => sum + call.characters, 0)).toBe((body + 3).length + (body + 4).length);
  } finally { await f.close(); }
});

it('automatically renews the correct grant for an already confirmed queue after a long answer or sleep', async () => {
  const f = setup();
  const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
  vi.stubGlobal('fetch', fetch);
  let clock: { mockRestore(): void } | undefined;
  try {
    const first = await f.service.dispatch({ op: 'send', requestId: randomUUID(), providerId: 'codex', scope: { kind: 'all' },
      context: {}, input: input('Long first answer') });
    expect(first.kind).toBe('sent');
    const { chatId } = fake<{ chatId: string }>(first);
    f.clearQueue();
    f.setStatus('active');
    const second = await f.service.dispatch({ op: 'send', chatId, requestId: randomUUID(), context: {}, input: input('Следующий вопрос') });
    expect(second).toMatchObject({ kind: 'sent', delivery: 'queued' });
    const saved = f.queue()[0]!;
    const pending = new Map<string, (context: any) => Promise<{ action: string; recheckAt: number }>>();
    fake<(bb: any) => void>(skazPlugin)({ server: { experimental_dataDir: f.dataDir },
      experimental_hooks: { on: (event: string, action: never) => pending.set(event, action) },
      agents: { configure: () => undefined, experimental_contributeMcpServers: () => undefined } });
    const dispatch = pending.get('message.dispatch')!;
    const afterSleep = Date.now() + 21 * 60_000;
    clock = vi.spyOn(Date, 'now').mockReturnValue(afterSleep);
    f.setStatus('idle');
    const before = f.pythonCalls.filter(call => call.route === 'activate').length;
    await f.service.settled(chatId);
    await dispatch({ thread: { id: 'thread', status: 'idle' }, host: { id: 'host' }, project: { id: 'project' },
      requestedExecution: { providerId: 'codex' }, queuedMessages: [saved], input: { blocks: saved.content } });
    const renewed = f.pythonCalls.filter(call => call.route === 'activate').length - before;
    expect(renewed).toEqual(1);
  } finally { clock?.mockRestore(); vi.unstubAllGlobals(); await f.close(); }
});
