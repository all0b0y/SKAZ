// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import type { BbChatSend } from '../../../frontend/src/api/bbChat';
import { planMessage } from '../../../frontend/src/api/bbPlan';
import type { BbChatBinding, BbChatBindings } from '../chatBindings';
import { openBbChatOutbox } from '../chatOutbox';
import { isBbChatRequest } from '../chatPolicy';
import { receiptReference } from '../chatReceipts';
import { createBbChatService } from '../chatService';
import type { BbChatSession } from '../chatService';
import type { BbChatSdk, ChatSdkQueueItem, ChatSdkThread } from '../chatSdk';
import { fake } from './fakes';

const input = (message: string): BbChatSend['input'] => ({ text: message, mentions: [], quotes: [], attachments: [] });
function setup(provider: BbChatBinding['provider_id'] = 'codex') {
  const queue: Array<ChatSdkQueueItem> = [];
  const thread: ChatSdkThread = { id: 'thread', projectId: 'project', providerId: provider, title: 'Chat',
    status: 'running', pinnedAt: null, createdAt: 10, updatedAt: 100 };
  let binding: BbChatBinding | null = { chat_id: 'chat', thread_id: thread.id, library_id: 'library', host_id: 'host',
    project_id: thread.projectId, provider_id: provider, title: 'Chat', scope: { kind: 'all' }, model: 'model',
    scope_revision: '1', archived_at_ms: null };
  const threads = {
    get: vi.fn(async ({ threadId }: { threadId: string }) => ({ ...thread, id: threadId })),
    defaultExecutionOptions: vi.fn(async () => ({ model: 'model', reasoningLevel: null })),
    timeline: vi.fn(async () => ({ rows: [], maxSeq: 0, timelinePage: { olderCursor: null } })),
    list: vi.fn(async (_options: Parameters<BbChatSdk['threads']['list']>[0]): Promise<Array<ChatSdkThread>> => []),
    spawn: vi.fn(async (options: Parameters<BbChatSdk['threads']['spawn']>[0]) => {
      thread.title = options.title ?? 'Chat';
      thread.projectId = options.projectId;
      queue.push({ id: 'new-q', threadId: thread.id, content: options.input, sendAt: options.sendAt, createdAt: 1, updatedAt: 1 } as (typeof queue)[number]);
      return { ...thread, status: 'pending' };
    }),
    update: vi.fn(async () => ({ ...thread })),
    send: vi.fn(async (request: Parameters<BbChatSdk['threads']['send']>[0]) => {
      const item = { id: 'q-' + queue.length, threadId: thread.id, content: request.input,
        sendAt: request.sendAt ?? null, createdAt: 1, updatedAt: 1 };
      queue.push(item);
      return { delivery: 'queued' as const, queuedMessage: item };
    }),
    stop: vi.fn(async () => ({ ...thread, status: 'idle' })),
    compact: vi.fn(async () => ({})),
    queuedMessages: {
      list: vi.fn(async () => [...queue]),
      update: vi.fn(async (request: Parameters<BbChatSdk['threads']['queuedMessages']['update']>[0]) => {
        const index = queue.findIndex(({ id }) => id === request.queuedMessageId);
        const previous = queue[index];
        if (!previous || previous.updatedAt !== request.expectedUpdatedAt) { throw new Error('Stale reservation'); }
        const updated = { ...previous, content: request.input ?? previous.content, updatedAt: 2,
          sendAt: request.sendAt === undefined ? previous.sendAt : request.sendAt };
        queue[index] = updated;
        return updated;
      }),
      delete: vi.fn(async ({ queuedMessageId }: { queuedMessageId: string }) => {
        const index = queue.findIndex(({ id }) => id === queuedMessageId);
        if (index < 0) { return { ok: false }; }
        queue.splice(index, 1);
        return { ok: true };
      }),
    },
    events: { list: vi.fn<BbChatSdk['threads']['events']['list']>().mockResolvedValue([]) },
  };
  const ready: BbChatSession = { client: { threads: fake(threads) },
    hostId: 'host', projectId: 'project', libraryId: 'library', workspace: '/synthetic' };
  let current: BbChatSession | undefined = ready;
  const bindings: BbChatBindings = {
    find: vi.fn(async id => binding?.chat_id === id ? binding : null),
    list: vi.fn(async () => binding ? [binding] : []),
    bind: vi.fn(async candidate => {
      binding = fake<BbChatBinding>({ ...candidate, model: candidate.model ?? null, scope_revision: '1',
        library_id: current!.libraryId, archived_at_ms: null });
      return binding;
    }),
    authorize: vi.fn(async () => undefined),
    dispatched: vi.fn(async () => undefined),
    cancelQueued: vi.fn(async () => undefined),
    archive: vi.fn(async () => undefined),
    restore: vi.fn(async () => undefined),
    resolveSources: vi.fn(async () => []),
  };
  const outbox = openBbChatOutbox(':memory:');
  const create = () => createBbChatService({ bindings, outbox, getSession: () => current });
  return { ...create(), create, thread, threads, bindings, queue, ready, outbox, input,
    useSession(value: BbChatSession | undefined) { current = value; }, resetBinding() { binding = null; } };
}

it('cancels the native queue row produced by a steering request that could not be sent immediately', async () => {
  const f = setup();
  try {
    const requestId = randomUUID();
    const reply = await f.dispatch({ op: 'send', chatId: 'chat', requestId, providerId: 'codex', mode: 'steer',
      context: {}, input: f.input(planMessage([{ action: 'Add', text: 'Проверить', after: null }])) });
    expect(reply).toMatchObject({ kind: 'sent', delivery: 'queued' });
    const list = await f.dispatch({ op: 'queue', chatId: 'chat' });
    expect(list).toMatchObject({ kind: 'queue', items: [{ id: 'q-0' }] });
    const removal = await f.dispatch({ op: 'queueDelete', chatId: 'chat', queuedId: 'q-0' });
    expect(removal).toEqual({ kind: 'done' });
    expect(f.queue).toHaveLength(0);
  } finally { f.outbox.close(); }
});

const asked = (seq: number, nativeId: string, receipt: string) => ({ type: 'client/turn/requested', threadId: 'thread', seq,
  data: { requestId: nativeId, input: [{ type: 'text', text: 'Question' }, receiptReference(receipt)] } });
const started = (seq: number, nativeId: string, turnId: string) => ({ type: 'turn/started', threadId: 'thread', seq,
  scope: { kind: 'turn', turnId }, data: { clientRequestId: nativeId } });

it('stops the named answer even when this message is not in the send journal', async () => {
  const f = setup();
  try {
    const receipt = randomUUID();
    const events: Array<any> = [asked(1, 'native-1', receipt), started(2, 'native-1', 'turn-1')];
    f.threads.events.list.mockImplementation(async () => fake([...events].reverse()));
    f.threads.stop.mockImplementation(async () => {
      events.push({ type: 'turn/completed', threadId: 'thread', seq: 3, scope: { kind: 'turn', turnId: 'turn-1' }, data: { status: 'interrupted' } });
      f.thread.status = 'idle';
      return { ...f.thread, status: 'idle' };
    });
    expect(await f.dispatch({ op: 'stop', chatId: 'chat', requestId: receipt })).toEqual({ kind: 'done' });
    expect(f.threads.stop).toHaveBeenCalledOnce();
  } finally { f.outbox.close(); }
});

it('does not stop the next answer when the named one has already ended', async () => {
  const f = setup();
  try {
    const first = randomUUID();
    const events = [asked(1, 'native-1', first), started(2, 'native-1', 'turn-1'),
      { type: 'turn/completed', threadId: 'thread', seq: 3, scope: { kind: 'turn', turnId: 'turn-1' }, data: { status: 'completed' } },
      asked(4, 'native-2', randomUUID()), started(5, 'native-2', 'turn-2')];
    f.threads.events.list.mockImplementation(async () => [...events].reverse());
    expect(await f.dispatch({ op: 'stop', chatId: 'chat', requestId: first })).toEqual({ kind: 'done' });
    expect(f.threads.stop).not.toHaveBeenCalled();
  } finally { f.outbox.close(); }
});

it('stops the running answer when its turn has already taken a later instruction', async () => {
  const f = setup();
  try {
    const first = randomUUID();
    const plan = randomUUID();
    const events: Array<any> = [asked(1, 'native-1', first), started(2, 'native-1', 'turn-1'), asked(3, 'native-2', plan),
      { type: 'turn/input/accepted', threadId: 'thread', seq: 4, scope: { kind: 'turn', turnId: 'turn-1' }, data: { clientRequestId: 'native-2' } }];
    f.threads.events.list.mockImplementation(async () => fake([...events].reverse()));
    f.threads.stop.mockImplementation(async () => {
      events.push({ type: 'turn/completed', threadId: 'thread', seq: 5, scope: { kind: 'turn', turnId: 'turn-1' }, data: { status: 'interrupted' } });
      f.thread.status = 'idle';
      return { ...f.thread, status: 'idle' };
    });
    expect(await f.dispatch({ op: 'stop', chatId: 'chat', requestId: first })).toEqual({ kind: 'done' });
    expect(f.threads.stop).toHaveBeenCalledOnce();
  } finally { f.outbox.close(); }
});

it('preserves an explicitly queued compaction through a restart before the answer finishes', async () => {
  const f = setup('acp-opencode');
  try {
    f.threads.events.list.mockImplementation(async ({ types }) => types?.includes('client/turn/requested') ?
      [{ type: 'client/turn/requested', threadId: 'thread', seq: 1, data: { input: [{ type: 'text', text: 'First question' }] } }] : []);
    expect(await f.dispatch({ op: 'compact', chatId: 'chat' })).toMatchObject({ kind: 'done', delivery: 'queued' });
    f.thread.status = 'idle';
    await f.create().settled('chat');
    expect(f.threads.compact).toHaveBeenCalledOnce();
  } finally { f.outbox.close(); }
});

it.each([
  ['another library', 'new-library', false],
  ['the same library', 'library', true],
])('keeps a cold submission in the library it was written in: %s', async (_name, opened, delivered) => {
  const f = setup();
  try {
    f.resetBinding();
    f.useSession(undefined);
    let ready!: () => void;
    const waiting = new Promise<void>(resolve => { ready = resolve; });
    const pending = f.dispatch({ op: 'send', requestId: randomUUID(), providerId: 'codex', scope: { kind: 'all' },
      libraryId: 'library', context: {}, input: f.input('Вопрос о моей библиотеке') }, () => waiting);
    f.useSession({ ...f.ready, libraryId: opened });
    ready();
    const result = await pending;
    if (delivered) {
      expect(result).toMatchObject({ kind: 'sent' });
      return;
    }
    expect(result).toMatchObject({ kind: 'error', code: 'BB_LIBRARY_CHANGED' });
    expect(f.bindings.bind).not.toHaveBeenCalled();
    expect(f.threads.spawn).not.toHaveBeenCalled();
    expect(f.queue).toHaveLength(0);
  } finally { f.outbox.close(); }
});

it('accepts the library of a message over IPC and refuses a malformed one', () => {
  const request = { op: 'send', requestId: randomUUID(), providerId: 'codex', scope: { kind: 'all' }, context: {},
    input: { text: 'Hello', mentions: [], quotes: [], attachments: [] } };
  expect(isBbChatRequest({ ...request, libraryId: 'lib-1' })).toBe(true);
  expect(isBbChatRequest({ ...request, libraryId: 7 })).toBe(false);
  expect(isBbChatRequest(request)).toBe(true);
});

it('rejects empty text and folds two calls with one persisted ID into one release', async () => {
  const f = setup();
  try {
    const send: BbChatSend = { op: 'send', chatId: 'chat', requestId: randomUUID(), providerId: 'codex',
      context: {}, input: f.input('  \n\t') };
    expect(await f.dispatch(send)).toMatchObject({ kind: 'error', code: 'BB_EMPTY_MESSAGE' });
    const request = { ...send, input: f.input('Вопрос и question: 🧪') };
    const responses = await Promise.all([f.dispatch(request), f.dispatch(request)]);
    expect(responses[0]).toMatchObject({ kind: 'sent', delivery: 'queued' });
    expect(responses[0]).toEqual(responses[1]);
    expect(f.threads.queuedMessages.update).toHaveBeenCalledOnce();
    expect(f.queue[0]?.content[0]).toEqual({ type: 'text', text: request.input.text });
  } finally { f.outbox.close(); }
});

it('cleans the prepared input if Python committed it before losing the compose reply during cancellation', async () => {
  const f = setup();
  try {
    const requestId = randomUUID();
    const savedInputs = new Map<string, string>();
    let entered!: () => void;
    let fail!: () => void;
    const composed = new Promise<void>(resolve => { entered = resolve; });
    const dropReply = new Promise<void>(resolve => { fail = resolve; });
    f.bindings.compose = async (_row, request) => {
      savedInputs.set(request.requestId, request.input.text);
      entered();
      await dropReply;
      throw new Error('Connection closed after remember_input committed');
    };
    f.bindings.cancelQueued = async (_row, id) => { savedInputs.delete(id); };
    const sending = f.dispatch({ op: 'send', chatId: 'chat', requestId, context: {}, input: f.input('Отменённый вопрос / cancelled question') });
    await composed;
    await f.dispatch({ op: 'cancelSend', requestId });
    fail();
    expect(await sending).toEqual({ kind: 'sendCancelled' });
    expect(f.queue).toHaveLength(0);
    const reopened = f.create();
    await reopened.dispatch({ op: 'snapshot', chatId: 'chat' });
    expect(savedInputs.has(requestId)).toBe(false);
  } finally { f.outbox.close(); }
});

it('keeps targeted Stop bounded when a released receipt cannot yet be identified', async () => {
  vi.useFakeTimers();
  const f = setup();
  try {
    const requestId = randomUUID();
    const response = await f.dispatch({ op: 'send', chatId: 'chat', requestId,
      context: {}, input: f.input('Answer may still be starting') });
    expect(response).toMatchObject({ kind: 'sent', delivery: 'queued' });
    f.queue.length = 0;
    f.thread.status = 'idle';
    f.threads.get.mockClear();
    f.threads.events.list.mockClear();
    const stopped = f.dispatch({ op: 'stop', chatId: 'chat', requestId });
    await vi.advanceTimersByTimeAsync(21_000);
    expect(await stopped).toMatchObject({ kind: 'error', code: 'BB_STOP_UNCONFIRMED' });
    expect(f.threads.events.list.mock.calls.length).toBeLessThanOrEqual(21);
  } finally { f.outbox.close(); vi.useRealTimers(); }
});

it('lets two different chats send concurrently without moving text or receipt between them', async () => {
  const f = setup();
  try {
    const original = await f.bindings.find('chat');
    if (!original) { throw new Error('Missing fixture binding'); }
    const rows = new Map([['chat', original], ['second-chat', { ...original, chat_id: 'second-chat', thread_id: 'second-thread' }]]);
    f.bindings.find = async id => rows.get(id) ?? null;
    const request = (chatId: string, message: string): BbChatSend => ({ op: 'send', chatId, requestId: randomUUID(),
      input: f.input(message), context: {} });
    f.threads.send.mockImplementation(async options => {
      const item = { id: 'row-' + options.threadId, threadId: options.threadId, content: options.input,
        sendAt: options.sendAt!, createdAt: 1, updatedAt: 1 };
      f.queue.push(item);
      return { delivery: 'queued', queuedMessage: item };
    });
    const a = request('chat', 'Вопрос первого чата');
    const b = request('second-chat', 'Second conversation question');
    await expect(Promise.all([f.dispatch(a), f.dispatch(b)])).resolves.toEqual([
      { kind: 'sent', chatId: a.chatId, requestId: a.requestId, delivery: 'queued' },
      { kind: 'sent', chatId: b.chatId, requestId: b.requestId, delivery: 'queued' },
    ]);
    const routed = f.threads.queuedMessages.update.mock.calls.map(([payload]) => [payload.threadId, payload.input[0]?.text]);
    expect(routed).toEqual([['thread', a.input.text], ['second-thread', b.input.text]]);
  } finally { f.outbox.close(); }
});

it('does not re-read the beginning of the SDK catalogue for every subsequent page', async () => {
  const f = setup();
  try {
    const original = await f.bindings.find('chat');
    if (!original) { throw new Error('Missing fixture binding'); }
    const rows = Array.from({ length: 360 }, (_, index) => ({ ...original, chat_id: 'chat-' + index, thread_id: 'thread-' + index }));
    const native = rows.map(row => ({ ...f.thread, id: row.thread_id }));
    f.bindings.list = vi.fn(async () => rows);
    let returned = 0;
    f.threads.list.mockImplementation(async ({ offset = 0, limit }) => {
      const page = native.slice(offset, offset + limit);
      returned += page.length;
      return page;
    });
    const seen = new Set<string>();
    for (let offset = 0; offset < rows.length; offset += 36) {
      const result = await f.dispatch({ op: 'list', offset, limit: 36, includeArchived: true });
      if (result.kind !== 'list') { throw new Error('Missing catalogue page'); }
      for (const chat of result.chats) { seen.add(chat.id); }
    }
    expect(seen.size).toBe(rows.length);
    expect(returned).toBeLessThanOrEqual(rows.length + 36);
  } finally { f.outbox.close(); }
});
