// @vitest-environment node

import { createHash, randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import type { BbChatScope, BbChatSend } from '../../../frontend/src/api/bbChat';
import type { BbChatBinding, BbChatBindings } from '../chatBindings';
import { openBbChatOutbox } from '../chatOutbox';
import { BbChatError, createBbChatService } from '../chatService';
import type { BbChatSdk, ChatSdkPrompt, ChatSdkQueueItem, ChatSdkThread } from '../chatSdk';

let closeLedger: (() => void) | undefined;
afterEach(() => { closeLedger?.(); });

const unsupported = async (): Promise<never> => { throw new Error('Unexpected SDK call'); };

interface AdoptionFixture { row: { chatId: string; scope: BbChatScope; title: string } | null }

function setup(onRelease?: () => Promise<void>) {
  const trace: Array<string> = [];
  const receipts: Array<string> = [];
  const scenarios = { grantUnavailable: false, ackUnavailable: false, bindUnavailable: false, loseRelease: false, loseBeforeRelease: false };
  const thread: ChatSdkThread = {
    id: 'hidden-native-thread', projectId: 'project', providerId: 'acp-hermes-agent', title: null,
    status: 'pending', createdAt: 1, updatedAt: 1, pinnedAt: null,
  };
  let queue: (ChatSdkQueueItem & { threadId: string }) | undefined;
  let eventData: { input: Array<ChatSdkPrompt> } | undefined;
  let binding: BbChatBinding | null = null;
  const adoption: AdoptionFixture = { row: null };
  const threads: BbChatSdk['threads'] = {
    defaultExecutionOptions: unsupported, send: unsupported,
    markRead: unsupported, pin: unsupported, retry: unsupported,
    stop: unsupported, timeline: unsupported, unpin: unsupported,
    async spawn(options) {
      trace.push('reserve');
      expect(options.sendAt).toBeGreaterThan(Date.now());
      expect(options.visibility).toBe('hidden');
      expect(options.permissionMode).toBe('accept-edits');
      queue = { id: 'row', threadId: thread.id, content: options.input, sendAt: options.sendAt, updatedAt: 1, createdAt: 1 };
      thread.title = options.title;
      return thread;
    },
    async search() {
      return { active: { results: [{ thread: { ...thread, id: 'other-library-thread', projectId: 'other-project' } }] }, archived: { results: [] } };
    },
    async list({ projectId, threadIds }) {
      return projectId === thread.projectId && (!threadIds || threadIds.includes(thread.id)) ? [thread] : [];
    },
    async get() { return thread; },
    async update() { trace.push('visible'); return thread; },
    events: { async list() { return eventData ? [{ type: 'client/turn/requested', threadId: thread.id, data: eventData }] : []; } },
    queuedMessages: {
      send: unsupported, delete: unsupported,
      async list() { return queue ? [queue] : []; },
      async update(options) {
        trace.push('release');
        await onRelease?.();
        expect(options.expectedUpdatedAt).toBe(queue?.updatedAt);
        if (scenarios.loseBeforeRelease) { throw new Error('Connection failed before write'); }
        if (scenarios.loseRelease) {
          eventData = { input: options.input };
          queue = undefined;
          throw new Error('Lost release reply');
        }
        queue = { id: options.queuedMessageId, threadId: options.threadId, content: options.input,
          sendAt: options.sendAt === undefined ? queue?.sendAt ?? null : options.sendAt, updatedAt: 2, createdAt: 1 };
        return queue;
      },
    },
  };
  const outbox = openBbChatOutbox(':memory:');
  closeLedger = outbox.close;
  const bindings: BbChatBindings = {
    async bind(input) {
      trace.push('bind');
      if (scenarios.bindUnavailable) { throw new Error('Binding unavailable'); }
      return binding = { ...input, scope_revision: '1', archived_at_ms: null, library_id: activeSession.libraryId, model: null };
    },
    async find(id) { return binding?.chat_id === id ? binding : null; },
    async list() { return binding ? [binding] : []; },
    async adoption(chatId) {
      if (adoption.row?.chatId !== chatId) { return null; }
      return { scope: adoption.row.scope, title: adoption.row.title };
    },
    async authorize() {
      trace.push('grant');
      if (scenarios.grantUnavailable) { throw new Error('Unavailable'); }
    },
    async dispatched(_binding, messageId) {
      if (scenarios.ackUnavailable) { throw new Error('Unavailable'); }
      receipts.push(messageId);
    },
    async archive() {}, async restore() {}, async resolveSources() { return []; },
  };
  let activeSession = { client: { threads }, hostId: 'host', projectId: 'project', libraryId: 'lib', workspace: '/skaz-private' };
  const warn = vi.fn();
  const service = createBbChatService({ bindings, outbox, warn, getSession: () => activeSession });
  const switchLibrary = () => {
    activeSession = { ...activeSession, libraryId: 'other-lib', projectId: 'other-project' };
  };
  const request: BbChatSend = { op: 'send', requestId: randomUUID(), providerId: 'acp-hermes-agent', scope: { kind: 'all' }, context: {},
    input: { text: 'Check the material', mentions: [], quotes: [], attachments: [] } };
  const setQueue = (item: ChatSdkQueueItem & { threadId: string }) => { queue = item; };
  const reconnect = () => { activeSession = { ...activeSession, client: { threads } }; };
  return { ...service, outbox, warn, reconnect, request, trace, receipts, scenarios, adoption, switchLibrary, threads, thread, bindings, setQueue, binding: () => binding };
}
function conversationFixture() {
  const f = setup();
  const threadId = f.thread.id;
  const root: BbChatBinding = { chat_id: 'root', thread_id: threadId, host_id: 'host', project_id: 'project',
    library_id: 'lib', provider_id: 'acp-hermes-agent', scope: { kind: 'all' }, scope_revision: 'one',
    archived_at_ms: null, title: 'A question', model: null };
  const all = new Map([[root.chat_id, root]]);
  const native = new Map([[threadId, f.thread]]);
  f.bindings.find = async id => all.get(id) ?? null;
  f.bindings.list = async () => [...all.values()];
  f.bindings.bind = async input => {
    const row = { ...root, ...input, continuation_leaf_id: null, model: input.model ?? null };
    if (input.continuation) {
      for (const parent of all.values()) { parent.continuation_leaf_id = input.chat_id; }
    }
    all.set(input.chat_id, row);
    return row;
  };
  f.threads.get = async ({ threadId }) => native.get(threadId) ?? unsupported();
  f.threads.list = async ({ threadIds }) => [...native.values()].filter(t => !threadIds || threadIds.includes(t.id));
  f.threads.update = async ({ threadId, title, visibility }) => {
    const thread = await f.threads.get({ threadId });
    if (title) { thread.title = title; }
    if (visibility) { thread.visibility = visibility; }
    return thread;
  };
  f.threads.spawn = vi.fn<typeof f.threads.spawn>(async opt => {
    const id = randomUUID();
    const thread = { ...f.thread, id, providerId: opt.providerId, title: opt.title, visibility: opt.visibility };
    native.set(id, thread);
    f.setQueue({ id: 'seed', threadId: id, content: opt.input, createdAt: 1, updatedAt: 1, sendAt: opt.sendAt });
    return thread;
  });
  const getQueue = f.threads.queuedMessages.list;
  const cleared = new Set<string>();
  f.threads.queuedMessages.list = async opt => (await getQueue(opt)).filter(item => 'threadId' in item && item.threadId === opt.threadId
    && !(item.id === 'seed' && cleared.has(opt.threadId)));
  f.threads.queuedMessages.delete = async opt => { cleared.add(opt.threadId); return { ok: true }; };
  f.threads.send = async opt => {
    const queuedMessage = { id: 'row', threadId: opt.threadId, content: opt.input, createdAt: 1, updatedAt: 1, sendAt: opt.sendAt ?? null };
    f.setQueue(queuedMessage);
    return { delivery: 'queued', queuedMessage };
  };
  const prompt = { id: 'first-question', kind: 'conversation', threadId, role: 'user', initiator: 'user', text: 'visible question',
    sourceSeqStart: 1, sourceSeqEnd: 1, createdAt: 1 };
  const reply = { id: 'first-reply', kind: 'conversation', threadId, role: 'assistant', turnId: 'first',
    text: 'visible answer', sourceSeqStart: 6, sourceSeqEnd: 7, createdAt: 8 };
  const rows: Array<unknown> = [prompt, reply];
  f.threads.timeline = async ({ threadId: id }) => ({ maxSeq: id === threadId ? 9 : 0, timelinePage: { olderCursor: null },
    rows: id === threadId ? rows : [] });
  const scope = { kind: 'turn', turnId: 'first' };
  const events = [
    { threadId, seq: 1, type: 'client/turn/requested', data: { requestId: 'native', execution: { model: 'old-model' },
      input: [{ type: 'text', visibility: 'agent-only', text: 'SKAZ transport receipt receipt1' }] } },
    { threadId, seq: 2, createdAt: 5, scope, type: 'turn/started', data: {} },
    { threadId, seq: 3, scope, type: 'turn/input/accepted', data: { clientRequestId: 'native' } },
    { threadId, seq: 9, createdAt: 15, scope, type: 'turn/completed', data: { status: 'completed' } },
  ];
  f.threads.events.list = async opt => opt.threadId === threadId
    ? events.filter(ev => opt.types.some(type => ev.type === type)).reverse() : [];
  return { ...f, root, all, native, prompt, reply, rows, events };
}

// The isolated SDK fixture above is derived from the snapshot's chatService.test.ts.
type Fixture = ReturnType<typeof conversationFixture>;
type Provider = BbChatBinding['provider_id'];
async function preview(f: Fixture, chatId = f.root.chat_id) {
  const result = await f.dispatch({ op: 'previewContinuation', chatId });
  if (result.kind !== 'continuation') { throw new Error(JSON.stringify(result)); }
  return result;
}
async function move(f: Fixture, providerId: Provider = 'codex', includeHistory = true, chatId = f.root.chat_id) {
  const approved = await preview(f, chatId);
  const request = { op: 'continueWith' as const, chatId, providerId, requestId: randomUUID(), version: approved.version,
    includeHistory, model: 'new-model', reasoning: 'high' };
  const result = await f.dispatch(request);
  if (result.kind !== 'forked') { throw new Error(JSON.stringify(result)); }
  const child = f.all.get(result.chatId);
  if (!child) { throw new Error('Missing binding'); }
  return { child, request, approved };
}

it.each([
  ['codex','acp-hermes-agent'], ['codex','acp-opencode'],
  ['acp-hermes-agent','codex'], ['acp-hermes-agent','acp-opencode'],
  ['acp-opencode','codex'], ['acp-opencode','acp-hermes-agent'],
] as const)('передаёт проверенный текст %s → %s и обратно, сохраняя область и привязку', async (from, to) => {
  const f = conversationFixture();
  f.thread.status = 'idle';
  f.root.provider_id = from;
  f.thread.providerId = from;
  f.root.scope = { kind: 'group', folder_id: 'subject-folder' };
  f.prompt.text = 'Какое решение мы приняли?';
  f.reply.text = 'Use the short version. Сохранить исходник.';
  const first = await move(f, to);
  expect(first.child.scope).toEqual(f.root.scope);
  expect(await f.dispatch(first.request)).toMatchObject({ kind: 'forked', chatId: first.child.chat_id });
  const second = await move(f, from, true, first.child.chat_id);
  expect(second.approved.text).toBe(first.approved.text);
  expect(await f.dispatch({ ...f.request, chatId: second.child.chat_id, providerId: from, scope: second.child.scope })).toMatchObject({ kind: 'sent' });
  const queue = await f.threads.queuedMessages.list({ threadId: second.child.thread_id });
  expect(queue[0]?.content.filter(i => i.visibility === 'agent-only' && i.text?.includes(first.approved.text))).toHaveLength(1);
  expect(await f.dispatch({ op: 'snapshot', chatId: f.root.chat_id })).toMatchObject({ kind: 'redirect', chatId: second.child.chat_id });
  expect(f.threads.spawn).toHaveBeenCalledTimes(2);
});

it('при возврате к OpenCode показывает последний выбор этого чата даже без передачи истории', async () => {
  const f = conversationFixture();
  f.thread.status = 'idle';
  f.thread.providerId = f.root.provider_id = 'acp-opencode';
  f.root.model = 'opencode/old-kimi';
  f.root.effort = 'low';
  const first = await move(f, 'codex');
  const second = await move(f, 'acp-opencode', true, first.child.chat_id);
  second.child.model = 'openai/gpt-6.2-sol';
  const final = await move(f, 'codex', false, second.child.chat_id);
  const view = await f.dispatch({op:'snapshot',chatId:final.child.chat_id});
  if (view.kind !== 'snapshot') { throw new Error(JSON.stringify(view)); }
  expect(view.chat.chainChoices).toEqual({
    opencode:{model:'openai/gpt-6.2-sol',effort:'high'},codex:{model:'new-model',effort:'high'},
  });
  const approved = await preview(f, final.child.chat_id);
  expect(approved.text).toBe('');
  expect(approved).not.toHaveProperty('chainChoices');
});

it('оставляет пустой выбор агента в цепочке и не ищет его в несвязанных чатах', async () => {
  const f = conversationFixture();
  f.root.model = '  ';
  f.root.effort = 'high';
  f.all.set('other', {...f.root,chat_id:'other',provider_id:'acp-opencode',model:'other-model'});
  const { child } = await move(f, 'codex');
  const view = await f.dispatch({op:'snapshot',chatId:child.chat_id});
  if (view.kind !== 'snapshot') { throw new Error(JSON.stringify(view)); }
  expect(view.chat.chainChoices).toEqual({
    hermes:{model:null,effort:null},codex:{model:'new-model',effort:'high'},
  });
});

it('отказывает при активном ходе, ожидающем решении, непустой очереди и изменившемся тексте', async () => {
  const f = conversationFixture();
  const approved = await preview(f);
  f.thread.status = 'active';
  expect(await f.dispatch({ op: 'previewContinuation', chatId: f.root.chat_id })).toMatchObject({ code: 'BB_CHAT_BUSY' });
  f.thread.status = 'idle';
  f.bindings.hasPendingDecision = async () => true;
  expect(await f.dispatch({ op: 'previewContinuation', chatId: f.root.chat_id })).toMatchObject({ code: 'BB_CHAT_BUSY' });
  f.bindings.hasPendingDecision = async () => false;
  const queue = f.threads.queuedMessages.list;
  f.threads.queuedMessages.list = async () => Array.from({ length: 50 }, (_, i) => ({
    id: 'queued-' + i, threadId: f.root.thread_id, content: [{ type: 'text', text: 'Waiting' }], createdAt: 1, updatedAt: 1, sendAt: null,
  }));
  expect(await f.dispatch({ op: 'previewContinuation', chatId: f.root.chat_id })).toMatchObject({ code: 'BB_CHAT_BUSY' });
  f.threads.queuedMessages.list = queue;
  f.reply.text += ' Text changed after confirmation.';
  expect(await f.dispatch({ op: 'continueWith', chatId: f.root.chat_id, requestId: randomUUID(),
    providerId: 'codex', version: approved.version, includeHistory: true })).toMatchObject({ code: 'BB_PREVIEW_CHANGED' });
  expect(f.threads.spawn).not.toHaveBeenCalled();
});

// Новый материал не меняет область: сервер держит `scope_revision` прежним, а для старых связей отдаёт
// нынешнюю метку родителя (A6, `test_context_more.py`). Окно верит метке сервера, а не той, что запомнило само.
it.each([true, false])('показывает переписку, когда сервер обновил метку прежней связи (includeHistory=%s)', async includeHistory => {
  const f = conversationFixture();
  f.root.scope_revision = 'materials-before-add';
  const { child } = await move(f, 'codex', includeHistory);
  f.root.scope_revision = 'settings-only';
  child.scope_revision = 'settings-only-child';
  child.expected_parent_scope_revision = 'settings-only';
  const view = await f.dispatch({ op: 'snapshot', chatId: child.chat_id });
  expect(view).toMatchObject({ kind: 'snapshot', chat: { messages: [{ role: 'user' }, { role: 'assistant' }] } });
});

it('не показывает прежнюю переписку, когда область родителя сменилась', async () => {
  const f = conversationFixture();
  const { child } = await move(f);
  f.root.scope_revision = 'another-area';
  expect(await f.dispatch({ op: 'snapshot', chatId: child.chat_id })).toMatchObject({ kind: 'error' });
});

it('показывает чат после сбоя публикации нового агента и восстанавливает тот же запрос', async () => {
  const f = conversationFixture();
  f.thread.status = 'idle';
  f.thread.visibility = 'visible';
  const approved = await preview(f);
  const publish = f.threads.update;
  f.threads.update = vi.fn(publish).mockRejectedValueOnce(new Error('Native update unavailable'));
  const action = { op: 'continueWith' as const, chatId: f.root.chat_id, requestId: randomUUID(),
    providerId: 'codex' as const, version: approved.version, includeHistory: true };
  expect(await f.dispatch(action)).toMatchObject({ kind: 'error', retainRequestId: true });
  const hidden = await f.dispatch({ op: 'list', limit: 20, offset: 0 });
  expect(await f.dispatch({ op: 'snapshot', chatId: f.root.chat_id })).toMatchObject({ kind: 'redirect' });
  await f.dispatch({ op: 'previewContinuation', chatId: f.root.chat_id });
  const recovered = await f.dispatch(action);
  expect(recovered).toMatchObject({ kind: 'forked' });
  expect(f.threads.spawn).toHaveBeenCalledTimes(1);
  expect(hidden).toMatchObject({ kind: 'list', chats: [expect.any(Object)] });
});

it('подтверждает историю один раз, пока BB ожидает выполнения первых двух сообщений', async () => {
  const f = conversationFixture();
  const { child, approved } = await move(f);
  const native = f.native.get(child.thread_id);
  if (!native) { throw new Error('Missing native chat'); }
  const releases = vi.spyOn(f.threads.queuedMessages, 'update');
  expect(await f.dispatch({ ...f.request, chatId: child.chat_id, providerId: child.provider_id })).toMatchObject({ kind: 'sent' });
  // The first reservation has been released to the queue. No client/turn/requested
  // has arrived yet. A second user request is allowed to enter the same queue.
  expect(await f.dispatch({ ...f.request, requestId: randomUUID(), chatId: child.chat_id, providerId: child.provider_id,
    input: { ...f.request.input, text: 'Follow-up while starting' } })).toMatchObject({ kind: 'sent' });
  const copies = releases.mock.calls.flatMap(([call]) => call.input.filter(item => item.text?.includes(approved.text)));
  expect(copies).toHaveLength(1);
});

it('не обходит весь каталог чатов ради первых 20 после единственной смены агента', async () => {
  const f = conversationFixture();
  f.thread.status = 'idle';
  f.thread.visibility = 'visible';
  for (let i = 0; i < 1200; i += 1) {
    const id = 'chat-' + i;
    const threadId = 'native-' + id;
    f.all.set(id, { ...f.root, chat_id: id, thread_id: threadId, continuation_leaf_id: null });
    f.native.set(threadId, { ...f.thread, id: threadId, updatedAt: i + 2 });
  }
  const requests = vi.fn<typeof f.threads.list>(async ({ threadIds, limit, offset = 0 }) =>
    [...f.native.values()].filter(t => !threadIds || threadIds.includes(t.id))
      .sort((a, b) => b.updatedAt - a.updatedAt).slice(offset, offset + limit));
  f.threads.list = requests;
  const durations: Array<number> = [];
  async function page() {
    const start = performance.now();
    const output = await f.dispatch({ op: 'list', limit: 20, offset: 0 });
    durations.push(Number((performance.now() - start).toFixed(3)));
    expect(output).toMatchObject({ kind: 'list', chats: Array(20).fill(expect.any(Object)) });
    return requests.mock.calls.length;
  }
  const before = await page();
  requests.mockClear();
  const bind = f.bindings.bind;
  f.bindings.bind = async input => {
    const row = await bind(input);
    for (const entry of f.all.values()) {
      if (entry.chat_id !== f.root.chat_id) { entry.continuation_leaf_id = null; }
    }
    return row;
  };
  await move(f, 'codex', false);
  requests.mockClear();
  const after = await page();
  expect(after).toBeLessThanOrEqual(before + 1);
});

it('измеряет работу при предпросмотре, подтверждении и первом вопросе', async () => {
  const f = conversationFixture();
  const get = vi.spyOn(f.threads, 'get');
  const timeline = vi.spyOn(f.threads, 'timeline');
  const events = vi.spyOn(f.threads.events, 'list');
  const queue = vi.spyOn(f.threads.queuedMessages, 'list');
  const parentCounts: Array<Record<string, number>> = [];
  function measure() {
    parentCounts.push(Object.fromEntries(Object.entries({ get, timeline, events, queue })
      .map(([key, method]) => [key, method.mock.calls.filter(([call]) => call.threadId === f.root.thread_id).length])));
    get.mockClear(); timeline.mockClear(); events.mockClear(); queue.mockClear();
  }
  const approved = await preview(f);
  measure();
  const linked = await f.dispatch({ op: 'continueWith', chatId: f.root.chat_id, providerId: 'acp-opencode',
    requestId: randomUUID(), version: approved.version, includeHistory: true });
  expect(linked.kind).toBe('forked');
  if (linked.kind !== 'forked') { throw new Error(linked.kind); }
  measure();
  expect(await f.dispatch({ ...f.request, chatId: linked.chatId, providerId: 'acp-opencode' })).toMatchObject({ kind: 'sent' });
  measure();
  expect(parentCounts.every(row => (row.get ?? 0) <= 1)).toBe(true);
});

it('повторяет тот же подтверждённый переход после открытия сохранённого журнала SQLite', async () => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const f = conversationFixture();
  const temporary = await mkdtemp(join(tmpdir(), 'skaz-agents-audit-'));
  const path = join(temporary, 'outbox.sqlite');
  const connection = { client:{threads:f.threads}, libraryId:'lib',projectId:'project',hostId:'host',workspace:temporary };
  const options = { bindings:f.bindings, getSession:() => connection };
  const approved = await preview(f);
  const action = { op:'continueWith' as const, chatId:f.root.chat_id, requestId:randomUUID(), providerId:'codex' as const,
    version:approved.version, includeHistory:false, model:'fixture-model', reasoning:'high' };
  let persisted = openBbChatOutbox(path);
  try {
    const first = createBbChatService({...options,outbox:persisted});
    const result = await first.dispatch(action);
    if (result.kind !== 'forked') {throw new Error(JSON.stringify(result));}
    persisted.close();
    persisted = openBbChatOutbox(path);
    const restarted = createBbChatService({...options,outbox:persisted});
    expect(await restarted.dispatch(action)).toEqual(result);
    expect(f.threads.spawn).toHaveBeenCalledTimes(1);
    expect(await restarted.dispatch({op:'snapshot',chatId:f.root.chat_id})).toEqual({kind:'redirect',chatId:result.chatId});
    expect(await restarted.dispatch({op:'snapshot',chatId:result.chatId})).toMatchObject({kind:'snapshot',
      chat:{id:result.chatId,model:'fixture-model',effort:'high',messages:[{role:'user'},{role:'assistant'}]}});
    expect(await restarted.dispatch({...f.request,chatId:result.chatId,providerId:'codex'})).toMatchObject({kind:'sent'});
    const child = f.all.get(result.chatId);
    if (!child) {throw new Error('Missing child');}
    const queue = await f.threads.queuedMessages.list({threadId:child.thread_id});
    expect(JSON.stringify(queue)).not.toContain(approved.text);
  } finally {
    persisted.close();
    await rm(temporary,{recursive:true,force:true});
  }
});

it('сохраняет явный сброс модели и reasoning Codex в текущем треде и не создаёт новый', async () => {
  const f = conversationFixture();
  f.root.provider_id = f.thread.providerId = 'codex';
  f.root.model = 'selected-model';
  f.root.effort = 'high';
  const save = vi.fn(async (_id: string, change: {model?:string|null;effort?:string|null}) => {
    f.root.model = change.model ?? null;
    f.root.effort = change.effort ?? null;
  });
  f.bindings.syncChat = save;
  const update = vi.spyOn(f.threads,'update');
  expect(await f.dispatch({op:'configure',chatId:f.root.chat_id,model:null,reasoning:null})).toEqual({kind:'done'});
  expect(update).toHaveBeenCalledWith({threadId:f.root.thread_id,model:null,reasoningLevel:null});
  expect(save).toHaveBeenCalledWith(f.root.chat_id,{configure:true,model:null,effort:null,provider_id:f.root.provider_id});
  expect(await f.dispatch({op:'snapshot',chatId:f.root.chat_id})).toMatchObject({kind:'snapshot',chat:{
    model:null,effort:null,messages:[{model:'old-model'},{model:'old-model'}],
  }});
  expect(f.threads.spawn).not.toHaveBeenCalled();
});

it('передаёт картинку, которую человек явно заново приложил в чате нового агента', async () => {
  const f = conversationFixture();
  const old = await move(f,'acp-opencode',false);
  f.bindings.compose = vi.fn(async () => ({text:'Scoped description',pictures:['/unused/audit-image.png']}));
  const release = vi.spyOn(f.threads.queuedMessages,'update');
  const input = {...f.request.input,text:'Что на картинке? What is in the image?',attachments:['new-image']};
  const result = await f.dispatch({...f.request,chatId:old.child.chat_id,providerId:old.child.provider_id,input});
  expect(result).toMatchObject({kind:'sent'});
  expect(f.bindings.compose).toHaveBeenCalledWith(expect.objectContaining({chat_id:old.child.chat_id}),
    expect.objectContaining({input:expect.objectContaining({attachments:['new-image']})}));
  expect(release.mock.calls[0]?.[0].input).toContainEqual({type:'localImage',path:'/unused/audit-image.png',visibility:'agent-only'});
  expect(JSON.stringify(release.mock.calls)).not.toContain(f.reply.text);
});

it.each([
  ['acp-hermes-agent','openrouter:one','ollama:two'],
  ['acp-hermes-agent','custom:host:one','custom:local:two'],
  ['acp-opencode','openrouter/one','ollama/two'],
] as const)('меняет поставщика %s с %s на %s только через отдельный поток', async (agent, before, after) => {
  const f = conversationFixture();
  f.root.provider_id = agent;
  f.thread.providerId = agent;
  f.root.model = before;
  f.thread.status = 'idle';
  expect(await f.dispatch({op:'configure', chatId:'root', model:after})).toMatchObject({code:'BB_PROVIDER_FIXED'});
  expect(await f.dispatch({op:'configure', chatId:'root', model:null})).toMatchObject({code:'BB_PROVIDER_FIXED'});
  expect(await f.dispatch({...f.request,chatId:'root',providerId:agent,model:after})).toMatchObject({code:'BB_PROVIDER_FIXED'});
  const approved = await preview(f);
  const request = {op:'continueWith' as const, chatId:'root',providerId:f.root.provider_id,model:after,
    includeHistory:true,requestId:randomUUID(),version:approved.version};
  const result = await f.dispatch(request);
  expect(result).toMatchObject({kind:'forked'});
  if (result.kind === 'forked') {
    expect(f.all.get(result.chatId)).toMatchObject({model:after,parent_chat_id:'root',shared_files:[]});
  }
});

it.each([
  ['catalog/one','catalog/two','openrouter','ollama',true],
  ['first','second',undefined,undefined,true],
  ['first','second','openrouter','openrouter',false],
] as const)('сверяет получателей %s и %s по каталогу (%s и %s)',async (before,after,source,destination,review) => {
  const f = conversationFixture();
  f.root.provider_id = f.thread.providerId = 'acp-opencode';
  f.root.model = before;
  const session = {client:{threads:f.threads},libraryId:'lib',projectId:'project',hostId:'host',workspace:'/unused'};
  const service = createBbChatService({bindings:f.bindings,outbox:f.outbox,getSession:()=>session,
    getRouteProviderId:(_provider,model)=>model===before ? source : destination});
  const update = vi.spyOn(f.threads,'update');
  const outcome = await service.dispatch({op:'configure',chatId:'root',model:after});
  expect(outcome).toMatchObject(review ? {code:'BB_PROVIDER_FIXED'} : {kind:'done'});
  expect(update).toHaveBeenCalledTimes(review ? 0 : 1);
});

it('не публикует продолжение, если запись привязана к другому получателю', async () => {
  const f = conversationFixture();
  const bind = f.bindings.bind;
  f.bindings.bind = async input => bind({...input,model:'elsewhere/model'});
  const approved = await preview(f);
  const update = vi.spyOn(f.threads, 'update');
  expect(await f.dispatch({op:'continueWith',chatId:'root',providerId:'acp-opencode',model:'local/model',
    includeHistory:true,requestId:randomUUID(),version:approved.version})).toMatchObject({code:'BB_CHAT_MISMATCH'});
  expect(update).not.toHaveBeenCalled();
});

it('проверяет версию аккаунта перед выдачей доступа к истории и файлам', async () => {
  const f = conversationFixture();
  const session = {client:{threads:f.threads},libraryId:'lib',projectId:'project',hostId:'host',workspace:'/unused'};
  const beforePrompt = vi.fn().mockRejectedValue(new BbChatError('BB_ACCOUNT_CHANGED','Review the account.'));
  const service = createBbChatService({bindings:f.bindings, outbox:f.outbox, getSession:()=>session, beforePrompt});
  const approved = await preview(f);
  const revision = 'a'.repeat(32);
  const bind = vi.spyOn(f.bindings,'bind');
  expect(await service.dispatch({op:'continueWith',chatId:'root',providerId:'acp-opencode',model:'openrouter/model',
    includeHistory:true,accountRevision:revision,requestId:randomUUID(),version:approved.version}))
    .toMatchObject({code:'BB_ACCOUNT_CHANGED'});
  expect(beforePrompt).toHaveBeenCalledWith('acp-opencode','openrouter/model',revision);
  expect(bind).not.toHaveBeenCalled();
  expect(f.root.continuation_leaf_id).toBeUndefined();
});

it('включает в первое сообщение только подтверждённые вложения и ограничивает повторную передачу', async () => {
  const f = conversationFixture();
  f.thread.status = 'idle';
  const file = {id:'file-' + 'd'.repeat(32),name:'Shared.pdf'};
  const other = {id:'file-' + 'b'.repeat(32),name:'Private.pdf'};
  const input = {text:'Read this',attachments:[file.id,other.id],mentions:[],quotes:[]};
  f.bindings.inputs = async () => ({inputs:{receipt1:input},files:{receipt1:[file,other]}});
  const initial = await preview(f);
  expect(initial.files).toEqual([file,other]);
  expect(initial.text).not.toContain(file.name);
  const picked = await f.dispatch({op:'previewContinuation',chatId:'root',sharedFiles:[file.id]});
  if (picked.kind !== 'continuation') {throw new Error(picked.kind);}
  expect(picked.plainVersion).toBe(initial.version);
  expect(picked.text).toContain(file.name);
  expect(picked.text).not.toContain(other.name);
  const request = {op:'continueWith' as const,chatId:'root',providerId:'codex' as const,
    includeHistory:true,requestId:randomUUID(),version:picked.version};
  expect(await f.dispatch({...request,sharedFiles:[other.id]})).toMatchObject({code:'BB_PREVIEW_CHANGED'});
  const child = await f.dispatch({...request,sharedFiles:[file.id]});
  if (child.kind !== 'forked') {throw new Error(child.kind);}
  expect((await preview(f, child.chatId)).files).toEqual([file]);
  const release = vi.spyOn(f.threads.queuedMessages,'update');
  expect(await f.dispatch({...f.request,chatId:child.chatId,providerId:'codex'})).toMatchObject({kind:'sent'});
  const sent = JSON.stringify(release.mock.calls);
  expect(sent).toContain(file.name);
  expect(sent).not.toContain(other.name);
  expect(sent).not.toContain(other.id);
});

it.each([false,true])('возобновляет старое согласие только для показанного текста (изменён=%s)', async changed => {
  const f = conversationFixture();
  f.thread.status='idle';
  const file = {id:'file-' + 'c'.repeat(32),name:'Old.pdf'};
  const input = {text:'Prior question',attachments:[file.id],mentions:[],quotes:[]};
  f.bindings.inputs = async () => ({inputs:{receipt1:input},files:{receipt1:[file]}});
  const page = await f.dispatch({op:'snapshot',chatId:'root'});
  if (page.kind !== 'snapshot') {throw new Error(page.kind);}
  const ids = page.chat.messages.map(item=>item.id);
  const original = 'User: Prior question\nFile '+file.id+' · Old.pdf\n\nAssistant: visible answer';
  const legacy = createHash('sha256').update(JSON.stringify(['lib','root',f.root.thread_id,'one',ids,original])).digest('hex');
  const {child} = await move(f);
  child.continuation_version = legacy;
  if (changed) {f.reply.text='A different answer';}
  const release = vi.spyOn(f.threads.queuedMessages,'update');
  const outcome = await f.dispatch({...f.request,chatId:child.chat_id,providerId:'codex'});
  if (changed) {
    expect(outcome).toMatchObject({code:'BB_PREVIEW_CHANGED'});
    expect(release).not.toHaveBeenCalled();
    return;
  }
  expect(outcome).toMatchObject({kind:'sent'});
  const sent = JSON.stringify(release.mock.calls);
  expect(sent).toContain('Prior question');
  expect(sent).toContain('visible answer');
  expect(sent).not.toContain(file.name);
  expect(sent).not.toContain(file.id);
});
