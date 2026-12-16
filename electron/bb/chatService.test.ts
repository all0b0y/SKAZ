// @vitest-environment node

import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BbChatScope, BbChatSend } from '../../frontend/src/api/bbChat';
import { planMessage } from '../../frontend/src/api/bbPlan';
import type { BbChatBinding, BbChatBindings } from './chatBindings';
import { openBbChatOutbox } from './chatOutbox';
import { createBbChatService } from './chatService';
import { setChatTimingSink } from './chatWatch';
import type { BbChatSdk, ChatSdkPrompt, ChatSdkQueueItem, ChatSdkThread } from './chatSdk';

let closeLedger: (() => void) | undefined;
afterEach(() => { closeLedger?.(); });

const unsupported = async (): Promise<never> => { throw new Error('Unexpected SDK call'); };

interface AdoptionFixture { row: { chatId: string; scope: BbChatScope; title: string } | null }

function barrier() {
  let resolveBarrier: (() => void) | undefined;
  const wait = new Promise<void>((resolve) => { resolveBarrier = resolve; });
  return { wait, release: () => resolveBarrier?.() };
}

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
    fork: unsupported, markRead: unsupported, pin: unsupported, retry: unsupported,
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
        queue = { id: options.queuedMessageId, threadId: thread.id, content: options.input,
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
  return { ...service, warn, reconnect, request, trace, receipts, scenarios, adoption, switchLibrary, threads, thread, bindings, setQueue, binding: () => binding };
}

it('keeps the last plan on read failure only in that session and in its own answer', async () => {
  const { dispatch, request, thread, threads, warn, reconnect } = setup();
  const sent = await dispatch(request);
  if (sent.kind !== 'sent') { throw new Error('Expected a bound chat'); }
  const threadId = thread.id;
  const answer = { threadId, turnId: 'a', kind: 'conversation', role: 'assistant', id: 'answer',
    sourceSeqStart: 10, sourceSeqEnd: 11, createdAt: 10, text: 'First answer' };
  const rows: Array<unknown> = [answer];
  threads.timeline = async () => ({ rows, maxSeq: 17, timelinePage: { olderCursor: null } });
  threads.events.list = async ({ types }) => types.includes('item/completed') ? [{
    threadId, type: 'item/completed', scope: { kind: 'turn', turnId: 'a' }, createdAt: 4, seq: 4,
    data: { item: { type: 'planSteps', steps: [{ step: 'Check', status: 'active' }] } },
  }] : [];
  const read = async () => {
    const reply = await dispatch({ op: 'snapshot', chatId: sent.chatId });
    if (reply.kind !== 'snapshot') { throw new Error('Expected a snapshot'); }
    return reply.chat;
  };
  const original = (await read()).plan;
  expect(original).toMatchObject({ turnId: 'a', ended: true, steps: [{ text: 'Check', status: 'pending' }] });
  threads.events.list = async () => { throw new Error('sensitive event details'); };
  expect((await read()).plan).toEqual(original);
  expect(warn).toHaveBeenCalledWith(expect.stringMatching(/plan/i));
  expect(JSON.stringify(warn.mock.calls)).not.toContain('sensitive event details');
  rows.push({ ...answer, id: 'second', turnId: 'b', sourceSeqStart: 14, sourceSeqEnd: 15 });
  const next = await read();
  expect(next.plan).toBeUndefined();
  expect(next.messages[0]?.bbAssistant?.plan).toEqual(original);
  expect(next.messages[1]?.bbAssistant?.plan).toBeUndefined();
  reconnect();
  expect((await read()).messages[0]?.bbAssistant?.plan).toBeUndefined();
});

it('restores an engine archive left behind by a refused deletion before restoring the binding', async () => {
  const { dispatch, request, threads, thread, binding, bindings } = setup();
  await dispatch(request);
  const row = binding();
  if (!row) { throw new Error('Expected a bound thread'); }
  Object.assign(row, { archived_at_ms: 1 });
  Object.assign(thread, { archivedAt: 2 });
  const unarchive = vi.fn().mockResolvedValue(undefined);
  Object.assign(threads, { unarchive });
  const restore = vi.spyOn(bindings, 'restore');
  expect(await dispatch({ op: 'restore', chatId: row.chat_id })).toEqual({ kind: 'done' });
  expect(unarchive).toHaveBeenCalledExactlyOnceWith({ threadId: thread.id });
  expect(unarchive).toHaveBeenCalledBefore(restore);
});

it('starts the independent snapshot reads together and keeps the active pending state', async () => {
  const { dispatch, request, threads, thread } = setup();
  const sent = await dispatch(request);
  if (sent.kind !== 'sent') { throw new Error('Expected a bound chat'); }
  thread.status = 'active';
  const reading = barrier();
  const timeline = vi.fn<BbChatSdk['threads']['timeline']>().mockResolvedValue({
    rows: [], maxSeq: 2, timelinePage: { olderCursor: null },
  });
  const settings = vi.fn<BbChatSdk['threads']['defaultExecutionOptions']>().mockRejectedValue(new Error('Unavailable'));
  threads.get = async () => { await reading.wait; return thread; };
  threads.timeline = timeline;
  threads.defaultExecutionOptions = settings;
  threads.interactions = { async list() { return [{ status: 'pending' }]; } };
  const snapshot = dispatch({ op: 'snapshot', chatId: sent.chatId });
  try {
    await vi.waitFor(() => expect(timeline).toHaveBeenCalledOnce(), { timeout: 350 });
    expect(settings).toHaveBeenCalledOnce();
  } finally { reading.release(); }
  expect(await snapshot).toMatchObject({ kind: 'snapshot', chat: { state: 'answering', waiting_for_user: true, cursor: 2 } });
});

async function activeTurn() {
  const service = setup();
  const { request, threads, dispatch, thread } = service;
  threads.queuedMessages.send = async () => ({ delivery: 'sent' });
  const first = await dispatch({ ...request, mode: 'steer' });
  if (first.kind !== 'sent') { throw new Error('Expected a running turn'); }
  thread.status = 'active';
  const change: BbChatSend = { ...request, mode: 'steer', chatId: first.chatId, requestId: randomUUID(),
    input: { ...request.input, text: planMessage([{ action: 'Remove', step: 2, text: 'Optional task' }]) } };
  return { ...service, change };
}

describe('BB plan steering', () => {
  it('sends edits directly to the active thread once, with the private receipt and no placeholder', async () => {
    const { dispatch, change, thread, threads, trace, receipts, request } = await activeTurn();
    const send = vi.fn<BbChatSdk['threads']['send']>().mockResolvedValue({ delivery: 'sent' });
    threads.send = send;
    trace.length = 0;
    expect(await dispatch(change)).toMatchObject({ kind: 'sent', delivery: 'sent', chatId: change.chatId });
    expect(await dispatch(change)).toMatchObject({ kind: 'sent', delivery: 'sent' });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith({
      threadId: thread.id, permissionMode: 'accept-edits', mode: 'steer',
      input: [{ type: 'text', text: change.input.text },
        { type: 'text', visibility: 'agent-only', text: `SKAZ transport receipt ${change.requestId}` }],
    });
    expect(trace).toEqual(['grant']);
    expect(receipts).toEqual([request.requestId, change.requestId]);
  });

  it('leaves the running receipt intact for queued edits and rejects a provider mismatch', async () => {
    const { dispatch, change, threads, receipts, request } = await activeTurn();
    const send = vi.fn<BbChatSdk['threads']['send']>().mockResolvedValue({ delivery: 'queued' });
    threads.send = send;
    expect(await dispatch({ ...change, providerId: 'codex', requestId: randomUUID() }))
      .toMatchObject({ kind: 'error', code: 'BB_PROVIDER_FIXED' });
    expect(send).not.toHaveBeenCalled();
    expect(await dispatch(change)).toMatchObject({ kind: 'sent', delivery: 'queued' });
    expect(receipts).toEqual([request.requestId]);
  });

  it('keeps an idle plan edit on the ordinary held-message path', async () => {
    const { dispatch, change, threads, thread, receipts, request } = await activeTurn();
    thread.status = 'idle';
    const held: ChatSdkQueueItem & { threadId: string } = { id: 'plan-edit', threadId: thread.id, content: [], sendAt: null, updatedAt: 2, createdAt: 1 };
    const send = vi.fn<BbChatSdk['threads']['send']>(async ({ input, sendAt }) => {
      held.content = input;
      held.sendAt = sendAt ?? null;
      return { delivery: 'queued', queuedMessage: held };
    });
    threads.send = send;
    threads.queuedMessages.list = async () => [held];
    const update = vi.fn<BbChatSdk['threads']['queuedMessages']['update']>().mockResolvedValue(held);
    threads.queuedMessages.update = update;
    expect(await dispatch({ ...change, mode: 'auto' })).toMatchObject({ kind: 'sent', delivery: 'queued' });
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ threadId: thread.id, mode: 'queue-if-active' }));
    expect(update).toHaveBeenCalledWith(expect.objectContaining({
      queuedMessageId: held.id, sendAt: null, input: [
        { type: 'text', text: change.input.text },
        { type: 'text', text: `SKAZ transport receipt ${change.requestId}`, visibility: 'agent-only' },
      ],
    }));
    expect(receipts).toEqual([request.requestId]);
  });

  it('recovers only this thread’s receipt after a lost reply, without resending the edit', async () => {
    const { dispatch, change, thread, threads, receipts, request } = await activeTurn();
    const send = vi.fn<BbChatSdk['threads']['send']>().mockRejectedValue(new Error('Lost response'));
    threads.send = send;
    expect(await dispatch(change)).toMatchObject({ kind: 'sent', delivery: 'uncertain' });
    const data = { input: send.mock.calls[0]?.[0].input };
    threads.events.list = async () => [{ type: 'client/turn/requested', threadId: 'other', data }];
    expect(await dispatch(change)).toMatchObject({ kind: 'sent', delivery: 'uncertain' });
    expect(receipts).toEqual([request.requestId]);
    threads.events.list = async () => [{ type: 'client/turn/requested', threadId: thread.id, data }];
    expect(await dispatch(change)).toMatchObject({ kind: 'sent', delivery: 'sent' });
    expect(receipts).toEqual([request.requestId, change.requestId]);
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe('C5 trusted send', () => {
  it('leaves a queued receipt pending until dispatch and reuses it for a manual Send now', async () => {
    const { dispatch, request, receipts, threads } = setup();
    const result = await dispatch(request);
    if (result.kind !== 'sent') { throw new Error('Expected a queued message.'); }
    expect(receipts).toEqual([]);
    threads.queuedMessages.send = async () => {
      expect(receipts).toEqual([]);
      return { delivery: 'sent' };
    };
    expect(await dispatch({ op: 'queueSend', chatId: result.chatId, queuedId: 'row' })).toMatchObject({ kind: 'done' });
    expect(receipts).toEqual([request.requestId]);
  });

  it('selects the steering message receipt on explicit dispatch', async () => {
    const { dispatch, request, receipts, threads } = setup();
    threads.queuedMessages.send = async () => ({ delivery: 'sent' });
    expect(await dispatch({ ...request, mode: 'steer' })).toMatchObject({ kind: 'sent' });
    expect(receipts).toEqual([request.requestId]);
  });

  it('keeps the running answer on its original receipt when Send now is queued or fails', async () => {
    const { dispatch, request, receipts, threads, thread } = setup();
    threads.queuedMessages.send = async () => ({ delivery: 'sent' });
    const first = await dispatch({ ...request, mode: 'steer' });
    if (first.kind !== 'sent') { throw new Error('Expected a running answer.'); }
    thread.status = 'active';
    const next = randomUUID();
    threads.queuedMessages.list = async () => [{ id: 'next', createdAt: 2, updatedAt: 2, sendAt: null,
      content: [{ type: 'text', text: 'Next' }, { type: 'text', text: `SKAZ transport receipt ${next}`, visibility: 'agent-only' }] }];
    const sendNow = () => dispatch({ op: 'queueSend', chatId: first.chatId, queuedId: 'next' });
    threads.queuedMessages.send = async () => ({ delivery: 'queued' });
    expect(await sendNow()).toMatchObject({ kind: 'done', delivery: 'queued' });
    expect(receipts).toEqual([request.requestId]);
    threads.queuedMessages.send = async () => { throw new Error('Disconnected'); };
    expect(await sendNow()).toMatchObject({ kind: 'error' });
    expect(receipts).toEqual([request.requestId]);
    threads.queuedMessages.send = async () => ({ delivery: 'sent' });
    expect(await sendNow()).toMatchObject({ kind: 'done', delivery: 'sent' });
    expect(receipts).toEqual([request.requestId, next]);
  });

  it('does not activate a steering receipt on a failed update or deferred send', async () => {
    const { dispatch, request, threads, receipts, scenarios } = setup();
    scenarios.loseBeforeRelease = true;
    expect(await dispatch({ ...request, mode: 'steer' })).toMatchObject({ delivery: 'uncertain' });
    expect(receipts).toEqual([]);
    scenarios.loseBeforeRelease = false;
    threads.queuedMessages.send = async () => ({ delivery: 'queued' });
    expect(await dispatch({ ...request, mode: 'steer' })).toMatchObject({ delivery: 'queued' });
    expect(receipts).toEqual([]);
  });

  it('preserves confirmed delivery even if recording the steering receipt fails', async () => {
    const { dispatch, request, threads, scenarios, trace } = setup();
    scenarios.ackUnavailable = true;
    threads.queuedMessages.send = async () => ({ delivery: 'sent' });
    const send = () => dispatch({ ...request, mode: 'steer' });
    expect(await send()).toMatchObject({ kind: 'sent', delivery: 'sent' });
    expect(await send()).toMatchObject({ kind: 'sent', delivery: 'sent' });
    expect(trace.filter((item) => item === 'release')).toHaveLength(1);
  });

  it('rejects a historical retry before dispatching the exact currently failed native request', async () => {
    const { dispatch, request, threads, thread, trace } = setup();
    const started = await dispatch(request);
    if (started.kind !== 'sent') { throw new Error('Expected chat reservation.'); }
    thread.failedTurn = { turnRequestId: 'failed-request', inputAccepted: false, retryQueued: false };
    const row = { kind: 'conversation', role: 'user', initiator: 'user', threadId: thread.id, createdAt: 1000, text: 'Question' };
    threads.timeline = async () => ({ rows: [
      { ...row, id: 'historical', sourceSeqStart: 1, sourceSeqEnd: 1 },
      { ...row, id: 'current', sourceSeqStart: 8, sourceSeqEnd: 8 },
    ], maxSeq: 10, timelinePage: { olderCursor: null } });
    threads.events.list = async () => [{ type: 'client/turn/requested', threadId: thread.id, seq: 8,
      data: { requestId: 'failed-request' } }];
    threads.retry = async (args) => {
      expect(args).toEqual({ threadId: thread.id, turnRequestId: 'failed-request' });
      trace.push('retry');
      return { ok: true, delivery: 'queued', turnRequestId: 'retry-request', attempt: 1 };
    };
    expect(await dispatch({ op: 'retry', chatId: started.chatId, messageId: 'historical' }))
      .toMatchObject({ kind: 'error', code: 'BB_RETRY_UNAVAILABLE' });
    expect(trace.filter((step) => step === 'retry')).toEqual([]);
    expect(await dispatch({ op: 'retry', chatId: started.chatId, messageId: 'current' })).toEqual({ kind: 'done' });
    expect(trace.filter((step) => step === 'retry')).toEqual(['retry']);
  });

  it.each([null, 'Renamed discussion', 'Branch of Branch of Renamed discussion'])('forks the selected message with the displayed title (%s) and parent authority', async (title) => {
    const { dispatch, request, threads, thread, binding } = setup();
    const started = await dispatch(request);
    if (started.kind !== 'sent') { throw new Error('Expected chat reservation.'); }
    if (title) { thread.title = title; }
    const row = { kind: 'conversation', role: 'assistant', threadId: thread.id, createdAt: 1000, text: 'Selected answer' };
    threads.timeline = async () => ({ rows: [
      { ...row, id: 'nested-other-thread', threadId: 'other', sourceSeqStart: 3, sourceSeqEnd: 5 },
      { ...row, id: 'selected', sourceSeqStart: 8, sourceSeqEnd: 12 },
      { ...row, id: 'later', sourceSeqStart: 21, sourceSeqEnd: 24 },
    ], maxSeq: 25, timelinePage: { olderCursor: null } });
    const child: ChatSdkThread = { ...thread, id: 'native-child' };
    threads.get = async ({ threadId }) => threadId === thread.id ? thread : child;
    const update = vi.fn<BbChatSdk['threads']['update']>().mockResolvedValue(child);
    threads.update = update;
    threads.fork = async (args) => {
      expect(args).toMatchObject({ sourceThreadId: thread.id, sourceSeqEnd: 12 });
      return child;
    };
    expect(await dispatch({ op: 'fork', chatId: started.chatId, messageId: 'nested-other-thread', requestId: randomUUID() }))
      .toMatchObject({ kind: 'error', code: 'BB_FORK_POINT_UNAVAILABLE' });
    const branch = await dispatch({ op: 'fork', chatId: started.chatId, messageId: 'selected', requestId: randomUUID() });
    expect(branch.kind).toBe('forked');
    const expected = title ? 'Renamed discussion' : request.input.text;
    expect(update).toHaveBeenCalledExactlyOnceWith({ threadId: child.id, title: expected, visibility: 'visible' });
    expect(binding()).toMatchObject({ thread_id: child.id, parent_chat_id: started.chatId,
      title: expected, expected_parent_scope_revision: '1' });
  });

  it.each(['source', 'create', 'binding'])('stops editing when the library changes during %s', async (step) => {
    const { dispatch, request, threads, thread, bindings, switchLibrary } = setup();
    const started = await dispatch(request);
    if (started.kind !== 'sent') { throw new Error('Expected chat reservation.'); }
    const child = { ...thread, id: 'native-child' };
    threads.get = async ({ threadId }) => {
      if (step === 'source') { switchLibrary(); }
      return threadId === thread.id ? thread : child;
    };
    const fork = vi.fn<BbChatSdk['threads']['fork']>(async () => {
      if (step === 'create') { switchLibrary(); }
      return child;
    });
    threads.fork = fork;
    const original = bindings.bind;
    const bind = vi.fn<BbChatBindings['bind']>(async (input) => {
      const result = await original(input);
      if (step === 'binding') { switchLibrary(); }
      return result;
    });
    bindings.bind = bind;
    const update = vi.fn<BbChatSdk['threads']['update']>().mockResolvedValue(child);
    threads.update = update;
    expect(await dispatch({ op: 'fork', chatId: started.chatId, requestId: randomUUID() }))
      .toMatchObject({ kind: 'error', code: 'BB_LIBRARY_CHANGED' });
    expect(fork).toHaveBeenCalledTimes(step === 'source' ? 0 : 1);
    expect(bind).toHaveBeenCalledTimes(step === 'binding' ? 1 : 0);
    expect(update).not.toHaveBeenCalled();
  });

  it('rejects an edit that points back to the source thread before binding or renaming it', async () => {
    const { dispatch, request, threads, thread, bindings } = setup();
    const started = await dispatch(request);
    if (started.kind !== 'sent') { throw new Error('Expected chat reservation.'); }
    threads.fork = async () => thread;
    const bind = vi.spyOn(bindings, 'bind');
    const update = vi.spyOn(threads, 'update');
    expect(await dispatch({ op: 'fork', chatId: started.chatId, requestId: randomUUID() }))
      .toMatchObject({ kind: 'error', code: 'BB_CHAT_MISMATCH' });
    expect(bind).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it('withholds the delivery confirmation needed to archive if the library changed while BB accepted the edit', async () => {
    const { dispatch, next, threads, switchLibrary, reserved } = await followUp();
    reserved.release();
    const release = threads.queuedMessages.update;
    threads.queuedMessages.update = async options => {
      const result = await release(options);
      switchLibrary();
      return result;
    };
    expect(await dispatch(next)).toMatchObject({ kind: 'error', code: 'BB_LIBRARY_CHANGED', retainRequestId: true });
  });

  it.each(['bb-turn:selected-turn', 'native:first'])('branches %s at the native turn end after paging', async (messageId) => {
    const { dispatch, request, threads, thread } = setup();
    const started = await dispatch(request);
    if (started.kind !== 'sent') { throw new Error('Expected chat reservation.'); }
    const row = { kind: 'conversation', role: 'assistant', threadId: thread.id, createdAt: 1000, text: 'Answer text' };
    threads.timeline = async ({ beforeAnchorSeq }) => beforeAnchorSeq === 20
      ? { rows: [
        { ...row, turnId: 'selected-turn', id: 'native:first', sourceSeqStart: 3, sourceSeqEnd: 7 },
        { ...row, turnId: 'selected-turn', id: 'native:last', sourceSeqStart: 9, sourceSeqEnd: 11 },
      ], maxSeq: 26, timelinePage: { olderCursor: null } }
      : { rows: [{ ...row, turnId: 'newer-turn', id: 'recent', sourceSeqStart: 20, sourceSeqEnd: 23 }],
        maxSeq: 26, timelinePage: { olderCursor: { anchorId: 'recent', anchorSeq: 20 } } };
    let terminalConfirmed = false;
    threads.events.list = async (args) => {
      expect(args).toMatchObject({ threadId: thread.id, beforeSeq: 27, types: ['turn/completed'] });
      return [
        { type: 'turn/completed', threadId: thread.id, seq: 25,
          scope: { kind: 'turn', turnId: 'newer-turn' }, data: { status: 'completed' } },
        { type: 'turn/completed', threadId: 'foreign-thread', seq: 24,
          scope: { kind: 'turn', turnId: 'selected-turn' }, data: { status: 'completed' } },
        ...(terminalConfirmed ? [{ type: 'turn/completed', threadId: thread.id, seq: 14,
          scope: { kind: 'turn', turnId: 'selected-turn' }, data: { status: 'completed' } }] : []),
      ];
    };
    const child: ChatSdkThread = { ...thread, id: 'native-child' };
    threads.get = async ({ threadId }) => threadId === thread.id ? thread : child;
    threads.update = async () => child;
    threads.fork = async (args) => {
      expect(args).toMatchObject({ sourceThreadId: thread.id, sourceSeqEnd: 14 });
      return child;
    };
    expect(await dispatch({ op: 'fork', chatId: started.chatId, messageId, requestId: randomUUID() }))
      .toMatchObject({ kind: 'error', code: 'BB_FORK_POINT_UNAVAILABLE' });
    terminalConfirmed = true;
    expect(await dispatch({ op: 'fork', chatId: started.chatId, messageId, requestId: randomUUID() }))
      .toMatchObject({ kind: 'forked' });
  });

  it('exports only assistant rows with exact completed evidence and preserves interrupted questions', async () => {
    const { dispatch, snapshotForContent, request, threads, thread } = setup();
    const started = await dispatch(request);
    expect(started.kind).toBe('sent');
    if (started.kind !== 'sent') { throw new Error('Expected chat reservation.'); }
    const row = { kind: 'conversation', threadId: thread.id, createdAt: 1000 };
    threads.timeline = async () => ({ rows: [
      { ...row, turnId: 'interrupted', id: 'u-interrupted', role: 'user', initiator: 'user', sourceSeqStart: 2,
        text: 'This question still belongs in the conversation.' },
      { ...row, turnId: 'interrupted', id: 'partial', role: 'assistant', sourceSeqStart: 3, text: 'Partial fragment.' },
      { ...row, turnId: 'completed', id: 'answer', role: 'assistant', sourceSeqStart: 6, text: 'Final answer.' },
      { ...row, turnId: 'unknown', id: 'unknown', role: 'assistant', sourceSeqStart: 9, text: 'No completion proof.' },
    ], maxSeq: 12, timelinePage: { olderCursor: null } });
    threads.events.list = async (query) => {
      expect(query).toEqual({ threadId: 'hidden-native-thread', order: 'desc', types: ['turn/completed'],
        afterSeq: 2, beforeSeq: 13, limit: 100 });
      return [
        { type: 'turn/completed', threadId: 'other-thread', seq: 12,
          scope: { kind: 'turn', turnId: 'unknown' }, data: { status: 'completed' } },
        { type: 'turn/completed', threadId: query.threadId, seq: 8,
          scope: { kind: 'turn', turnId: 'completed' }, data: { status: 'completed' } },
        { type: 'turn/completed', threadId: query.threadId, seq: 4,
          scope: { kind: 'turn', turnId: 'interrupted' }, data: { status: 'interrupted' } },
      ];
    };
    const result = await snapshotForContent({ op: 'snapshot', chatId: started.chatId });
    expect(result).toMatchObject({ kind: 'snapshot', chat: { messages: [
      { id: 'u-interrupted', role: 'user' }, { id: 'bb-turn:completed', role: 'assistant', state: 'done' },
    ] } });
  });

  it('adopts only the approved shell ID and uses its server-owned finding scope', async () => {
    const { dispatch, request, trace, adoption, binding } = setup();
    const forgedScope = { kind: 'finding', finding_id: 'fake' } as const;
    expect(await dispatch({ ...request, requestId: randomUUID(), scope: forgedScope }))
      .toMatchObject({ kind: 'error', code: 'BB_SCOPE_REQUIRED' });
    expect(trace).toEqual([]);

    const approved = { chatId: 'trusted-shell', title: 'Discussion', scope: { kind: 'finding', finding_id: 'trusted' } } as const;
    adoption.row = approved;
    expect(await dispatch({ op: 'snapshot', chatId: approved.chatId })).toEqual({ kind: 'adoptable', ...approved });
    expect(await dispatch({ ...request, chatId: approved.chatId, scope: forgedScope }))
      .toMatchObject({ kind: 'sent', chatId: approved.chatId, delivery: 'queued' });
    expect(binding()).toMatchObject({ chat_id: approved.chatId, scope: approved.scope, title: approved.title });
  });


  it('requires explicit provider selection before creating a new native chat', async () => {
    const { dispatch, request, trace } = setup();
    expect(await dispatch({ ...request, providerId: undefined }))
      .toMatchObject({ kind: 'error', code: 'BB_PROVIDER_REQUIRED' });
    expect(trace).toEqual([]);
  });

  it('never binds an interrupted native reservation to the newly active library', async () => {
    const { dispatch, request, trace, scenarios, switchLibrary, binding } = setup();
    scenarios.bindUnavailable = true;
    expect(await dispatch(request)).toMatchObject({ kind: 'error', retainRequestId: true });
    expect(trace).toEqual(['reserve', 'bind']);
    switchLibrary();
    scenarios.bindUnavailable = false;
    expect(await dispatch(request)).toMatchObject({ kind: 'error', code: 'BB_LIBRARY_CHANGED' });
    expect(binding()).toBeNull();
    expect(trace).toEqual(['reserve', 'bind']);
  });

  it('rejects competing changes to one chat while its native release is deferred', async () => {
    const started = barrier();
    const finish = barrier();
    const { dispatch, request, binding, threads } = setup(async () => {
      started.release();
      await finish.wait;
    });
    const sending = dispatch(request);
    try {
      await started.wait;
      const chatId = binding()?.chat_id;
      if (!chatId) { throw new Error('Expected the C3 binding'); }
      threads.timeline = async () => ({ rows: [], maxSeq: 0, timelinePage: { olderCursor: null } });
      expect(await dispatch({ op: 'snapshot', chatId })).toMatchObject({ kind: 'snapshot' });
      expect(await dispatch({ op: 'archive', chatId })).toMatchObject({ kind: 'error', code: 'BB_CHAT_BUSY' });
      expect(await dispatch({ op: 'restore', chatId })).toMatchObject({ kind: 'error', code: 'BB_CHAT_BUSY' });
      expect(await dispatch({ op: 'fork', chatId, requestId: randomUUID() })).toMatchObject({ kind: 'error', code: 'BB_CHAT_BUSY' });
    } finally {
      finish.release();
      await sending;
    }
    expect(await sending).toMatchObject({ kind: 'sent', delivery: 'queued' });
    const chatId = binding()?.chat_id;
    if (!chatId) { throw new Error('Expected the C3 binding'); }
    expect(await dispatch({ op: 'restore', chatId })).toEqual({ kind: 'done' });
  });

  it('keeps project-owned titles discoverable when native search has no scoped matches', async () => {
    const { dispatch, request } = setup();
    const sent = await dispatch(request);
    expect(sent.kind).toBe('sent');
    if (sent.kind !== 'sent') { throw new Error('Expected a scoped chat'); }
    expect(await dispatch({ op: 'list', search: 'material' })).toMatchObject({
      kind: 'list', chats: [{ id: sent.chatId, title: request.input.text }], boundChatIds: [sent.chatId],
    });
  });

  it('shares the in-flight reservation and writes the exact prompt only after the grant', async () => {
    const { dispatch, request, trace } = setup();
    const [a, b] = await Promise.all([dispatch(request), dispatch(request)]);
    expect(a).toMatchObject({ kind: 'sent', delivery: 'queued' });
    expect(b).toEqual(a);
    expect(trace).toEqual(['reserve', 'bind', 'grant', 'visible', 'release']);
  });

  it('holds a failed grant before releasing the same reservation on explicit retry', async () => {
    const { dispatch, request, trace, scenarios } = setup();
    scenarios.grantUnavailable = true;
    expect(await dispatch(request)).toMatchObject({ kind: 'error', retainRequestId: true });
    expect(trace).toEqual(['reserve', 'bind', 'grant']);
    scenarios.grantUnavailable = false;
    expect(await dispatch(request)).toMatchObject({ kind: 'sent', delivery: 'queued' });
    expect(trace).toEqual(['reserve', 'bind', 'grant', 'grant', 'visible', 'release']);
  });

  it('recovers a consumed queue row using the exact persisted native receipt', async () => {
    const { dispatch, request, trace, scenarios, receipts } = setup();
    scenarios.loseRelease = true;
    expect(await dispatch(request)).toMatchObject({ kind: 'sent', delivery: 'uncertain' });
    expect(await dispatch(request)).toMatchObject({ kind: 'sent', delivery: 'sent' });
    expect(receipts).toEqual([]);
    expect(trace.filter((item) => item === 'release')).toHaveLength(1);
  });

  it('reuses the still-held CAS row when the release never reached BB', async () => {
    const { dispatch, request, trace, scenarios } = setup();
    scenarios.loseBeforeRelease = true;
    expect(await dispatch(request)).toMatchObject({ kind: 'sent', delivery: 'uncertain' });
    scenarios.loseBeforeRelease = false;
    expect(await dispatch(request)).toMatchObject({ kind: 'sent', delivery: 'queued' });
    expect(trace.filter((item) => item === 'reserve')).toHaveLength(1);
  });
});

async function followUp() {
  const service = setup();
  const { dispatch, request, threads, thread, trace } = service;
  const first = await dispatch(request);
  if (first.kind !== 'sent') { throw new Error('Expected the initial reservation'); }
  thread.title = 'Reading';
  trace.length = 0;
  const reserved = barrier();
  const send = vi.fn<typeof threads.send>(async options => {
    await reserved.wait;
    const queuedMessage = { id: 'next', threadId: thread.id, content: options.input, sendAt: options.sendAt ?? null, updatedAt: 1, createdAt: 1 };
    service.setQueue(queuedMessage);
    return { delivery: 'queued', queuedMessage };
  });
  threads.send = send;
  return { ...service, reserved, send, next: { ...request, chatId: first.chatId, requestId: randomUUID() } };
}

it('delivers the next message after a manual stop exactly once, even after reconnect', async () => {
  const { dispatch, next, threads, thread, reserved, reconnect } = await followUp();
  thread.status = 'active';
  let paused = false;
  threads.stop = async () => {
    paused = true;
    thread.status = 'idle';
    return { ok: true, status: 'idle' };
  };
  threads.events.list = async ({ types }) => paused && types.includes('system/thread/interrupted')
    ? [{ type: 'system/thread/interrupted', threadId: thread.id, data: { reason: 'manual-stop' } }] : [];
  const update = vi.spyOn(threads.queuedMessages, 'update');
  const send = vi.fn<typeof threads.queuedMessages.send>(async () => ({ delivery: 'sent' as const }));
  threads.queuedMessages.send = send;
  expect(await dispatch({ op: 'stop', chatId: next.chatId })).toEqual({ kind: 'done' });
  reconnect();
  reserved.release();
  const delivered = await dispatch(next);
  expect(send).toHaveBeenCalledExactlyOnceWith({ threadId: thread.id, queuedMessageId: 'next', mode: 'auto' });
  expect(update.mock.calls[0]?.[0]).not.toHaveProperty('sendAt');
  expect(delivered).toMatchObject({ delivery: 'sent' });
  expect(await dispatch(next)).toEqual(delivered);
  expect(send).toHaveBeenCalledTimes(1);
});

it.each([true, false])('only a new root turn unpauses the queue (nested %s)', async nested => {
  const { dispatch, next, threads, thread, reserved } = await followUp();
  const threadId = thread.id;
  threads.events.list = async () => [
    { threadId, type: 'turn/started', data: {}, parentToolCallId: nested ? 'parent' : undefined },
    { threadId, type: 'client/turn/requested', data: {} },
    { threadId, type: 'system/thread/interrupted', data: { reason: 'manual-stop' } },
  ];
  const send = vi.fn<typeof threads.queuedMessages.send>(async () => ({ delivery: 'sent' as const }));
  threads.queuedMessages.send = send;
  reserved.release();
  expect(await dispatch(next)).toMatchObject({ delivery: nested ? 'sent' : 'queued' });
  expect(send).toHaveBeenCalledTimes(nested ? 1 : 0);
});

describe('parallel chat preparation', () => {
  it('uses the spawn receipt, overlaps binding and queue lookup, and measures through release', async () => {
    const { dispatch, request, bindings, threads, trace } = setup();
    const queue = barrier();
    const read = threads.queuedMessages.list;
    const list = vi.fn<typeof read>(async options => { await queue.wait; return read(options); });
    threads.queuedMessages.list = list;
    const get = vi.spyOn(threads, 'get');
    const compose = vi.fn<NonNullable<BbChatBindings['compose']>>().mockResolvedValue('Scoped notes');
    bindings.compose = compose;
    const times: Array<number> = [];
    setChatTimingSink(rows => { for (const row of rows) { if (row.metric === 'P09') { times.push(row.ms); } } });
    try {
      const sending = dispatch(request);
      try {
        await vi.waitFor(() => expect(trace).toEqual(['reserve', 'bind']), { timeout: 500, interval: 5 });
        expect(list).toHaveBeenCalledTimes(1);
        expect(get).not.toHaveBeenCalled();
      } finally { queue.release(); await sending; }
      expect(await sending).toMatchObject({ kind: 'sent', delivery: 'queued' });
      expect(list).toHaveBeenCalledTimes(1);
      expect(compose).toHaveBeenCalledTimes(1);
      expect(trace).toEqual(['reserve', 'bind', 'grant', 'visible', 'release']);
      expect(times).toHaveLength(1);
      expect(times[0]).toBeLessThanOrEqual(300);
    } finally { setChatTimingSink(); }
  });

  it('prepares an existing chat during its reservation and uses the returned CAS row once', async () => {
    const { dispatch, next, threads, bindings, reserved, send, trace } = await followUp();
    const list = vi.spyOn(threads.queuedMessages, 'list');
    const update = vi.spyOn(threads.queuedMessages, 'update');
    bindings.compose = async () => { trace.push('compose'); return 'Scoped notes'; };
    const sending = dispatch(next);
    try {
      await vi.waitFor(() => expect(trace).toEqual(['compose']), { timeout: 500, interval: 5 });
      expect(send).toHaveBeenCalledTimes(1);
      expect(update).not.toHaveBeenCalled();
    } finally { reserved.release(); await sending; }
    expect(await sending).toMatchObject({ kind: 'sent', delivery: 'queued' });
    expect(await dispatch(next)).toEqual(await sending);
    expect(list).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      queuedMessageId: 'next', expectedUpdatedAt: 1, sendAt: null,
      input: expect.arrayContaining([{ type: 'text', text: 'Scoped notes', visibility: 'agent-only' }]),
    }));
  });

  it('joins failed context preparation with the in-flight reservation before allowing a retry', async () => {
    const { dispatch, next, bindings, reserved, send, trace } = await followUp();
    bindings.compose = async () => { throw new Error('Cannot prepare the current context'); };
    const sending = dispatch(next);
    try {
      await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1), { timeout: 500, interval: 5 });
      expect(await dispatch({ op: 'archive', chatId: next.chatId })).toMatchObject({ code: 'BB_CHAT_BUSY' });
    } finally { reserved.release(); await sending; }
    expect(await sending).toMatchObject({ kind: 'error', retainRequestId: true });
    expect(trace).toEqual([]);
    bindings.compose = async () => 'Ready';
    expect(await dispatch(next)).toMatchObject({ kind: 'sent', delivery: 'queued' });
    expect(trace).toEqual(['grant', 'release']);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('rejects a different native project before composing context for an existing binding', async () => {
    const { dispatch, next, thread, bindings, reserved, send } = await followUp();
    reserved.release();
    thread.projectId = 'another-project';
    bindings.compose = vi.fn().mockResolvedValue('Scoped notes');
    expect(await dispatch(next)).toMatchObject({ kind: 'error', code: 'BB_CHAT_MISMATCH' });
    expect(send).not.toHaveBeenCalled();
    expect(bindings.compose).not.toHaveBeenCalled();
  });

  it('leaves a pre-existing discussion unbound until its exact reservation is confirmed', async () => {
    const { dispatch, request, adoption, threads, trace } = setup();
    adoption.row = { chatId: 'discussion', title: 'Discussion', scope: { kind: 'all' } };
    const original = threads.queuedMessages.list;
    threads.queuedMessages.list = async () => [];
    const send = { ...request, chatId: adoption.row.chatId };
    expect(await dispatch(send)).toMatchObject({ delivery: 'uncertain' });
    expect(trace).toEqual(['reserve']);
    threads.queuedMessages.list = original;
    expect(await dispatch(send)).toMatchObject({ delivery: 'queued' });
    expect(trace).toEqual(['reserve', 'bind', 'grant', 'visible', 'release']);
  });

  it('does not grant access when the library changes while preparing a prompt', async () => {
    const { dispatch, next, bindings, reserved, trace, switchLibrary } = await followUp();
    bindings.compose = async () => { switchLibrary(); return 'Original notes'; };
    reserved.release();
    expect(await dispatch(next)).toMatchObject({ code: 'BB_LIBRARY_CHANGED' });
    expect(trace).toEqual([]);
  });

  it('never releases a queue item replaced by a different request during recovery', async () => {
    const { dispatch, request, scenarios, threads, trace } = setup();
    scenarios.loseBeforeRelease = true;
    expect(await dispatch(request)).toMatchObject({ delivery: 'uncertain' });
    const old = (await threads.queuedMessages.list({ threadId: 'hidden-native-thread' }))[0];
    if (!old) { throw new Error('Expected a held reservation'); }
    threads.queuedMessages.list = async () => [{ ...old, updatedAt: 2, content: [{ type: 'text', text: 'Changed' }] }];
    scenarios.loseBeforeRelease = false;
    expect(await dispatch(request)).toMatchObject({ delivery: 'uncertain' });
    expect(trace.filter(step => step === 'release')).toHaveLength(1);
  });

  it.each(['content', 'owner', 'released'])('refuses an unproven fast-path reservation (%s)', async problem => {
    const { dispatch, next, threads, send, trace, setQueue } = await followUp();
    send.mockImplementationOnce(async ({ input, sendAt, threadId }) => {
      const queuedMessage = { id: 'other', updatedAt: 2, createdAt: 1, threadId: problem === 'owner' ? 'another' : threadId,
        sendAt: problem === 'released' ? null : sendAt ?? null,
        content: problem === 'content' ? [{ type: 'text', text: 'Different question' }] : input };
      setQueue(queuedMessage);
      return { delivery: 'queued', queuedMessage };
    });
    const update = vi.spyOn(threads.queuedMessages, 'update');
    expect(await dispatch(next)).toMatchObject({ delivery: 'uncertain' });
    expect(await dispatch(next)).toMatchObject({ delivery: 'uncertain' });
    expect(update).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(1);
    expect(trace).toEqual([]);
  });

  it('falls back to the owned queue row when BB omits the reservation payload', async () => {
    const { dispatch, next, threads, send, setQueue } = await followUp();
    send.mockImplementationOnce(async ({ input, sendAt, threadId }) => {
      setQueue({ id: 'original', threadId, content: input, sendAt: sendAt ?? null, updatedAt: 2, createdAt: 1 });
      return { delivery: 'queued' };
    });
    const update = vi.spyOn(threads.queuedMessages, 'update');
    expect(await dispatch(next)).toMatchObject({ delivery: 'queued' });
    expect(update).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ queuedMessageId: 'original', expectedUpdatedAt: 2 }));
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('recovers a lost manual send reply only from this thread’s receipt, acknowledging it once', async () => {
    const { dispatch, request, thread, threads, receipts } = setup();
    const steer = { ...request, mode: 'steer' as const };
    const send = vi.fn<typeof threads.queuedMessages.send>().mockRejectedValue(new Error('Lost reply'));
    threads.queuedMessages.send = send;
    expect(await dispatch(steer)).toMatchObject({ delivery: 'uncertain' });
    const [item] = await threads.queuedMessages.list({ threadId: thread.id });
    const data = { requestId: 'native-request', input: item?.content };
    threads.queuedMessages.list = async () => [];
    threads.events.list = async () => [
      { type: 'turn/input/accepted', threadId: thread.id, data: { clientRequestId: 'native-request' } },
      { type: 'client/turn/requested', threadId: 'another', data },
    ];
    expect(await dispatch(steer)).toMatchObject({ delivery: 'uncertain' });
    expect(receipts).toEqual([]);
    threads.events.list = async () => [{ type: 'client/turn/requested', threadId: thread.id, data }];
    expect(await dispatch(steer)).toMatchObject({ delivery: 'sent' });
    expect(await dispatch(steer)).toMatchObject({ delivery: 'sent' });
    expect(receipts).toEqual([request.requestId]);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('rechecks the library between preparing a steering row and explicitly sending it', async () => {
    const { dispatch, request, threads, receipts, switchLibrary } = setup();
    const update = threads.queuedMessages.update;
    threads.queuedMessages.update = async options => {
      const item = await update(options);
      switchLibrary();
      return item;
    };
    const send = vi.fn<typeof threads.queuedMessages.send>().mockResolvedValue({ delivery: 'sent' });
    threads.queuedMessages.send = send;
    expect(await dispatch({ ...request, mode: 'steer' })).toMatchObject({ code: 'BB_LIBRARY_CHANGED', retainRequestId: true });
    expect(send).not.toHaveBeenCalled();
    expect(receipts).toEqual([]);
  });

  it('recovers a steering payload prepared in a held row before its explicit send failed', async () => {
    const { dispatch, request, threads, trace, receipts } = setup();
    threads.queuedMessages.send = vi.fn<typeof threads.queuedMessages.send>()
      .mockRejectedValueOnce(new Error('Not submitted')).mockResolvedValue({ delivery: 'sent' });
    const steering = { ...request, mode: 'steer' as const };
    expect(await dispatch(steering)).toMatchObject({ delivery: 'uncertain' });
    expect(await dispatch(steering)).toMatchObject({ delivery: 'sent' });
    expect(receipts).toEqual([request.requestId]);
    expect(trace.filter(step => step === 'reserve')).toHaveLength(1);
  });
});
