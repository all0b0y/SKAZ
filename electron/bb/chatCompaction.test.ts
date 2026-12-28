// @vitest-environment node

import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import type { BbChatMessage, BbChatProvider, BbChatResponse } from '../../frontend/src/api/bbChat';
import type { BbChatBinding, BbChatBindings } from './chatBindings';
import { openBbChatOutbox } from './chatOutbox';
import { receiptReference } from './chatReceipts';
import type { BbChatSdk, ChatSdkQueueItem, ChatSdkThread } from './chatSdk';
import { createBbChatService } from './chatService';

let closeLedger: (() => void) | undefined;
afterEach(() => { closeLedger?.(); });

const unsupported = async (): Promise<never> => { throw new Error('Unexpected SDK call'); };
const RULES = 'Cite the lecture in every answer.';

interface Recorded { type: string; data: unknown; seq: number; threadId: string; createdAt: number; scope?: { kind: string; turnId?: string } }
interface Row {
  kind: string; sourceSeqStart: number; sourceSeqEnd: number; turnId?: string; role?: string; initiator?: string; text?: string;
  systemKind?: string; operationKind?: string; title?: string; detail?: string; status?: string;
}
type Reply = { status?: string; text?: string; error?: string };

/** A small stand-in for the engine: an event ledger, its timeline and its queue. Agents answer when told to. */
function engine(provider: BbChatProvider) {
  const threadId = 'native';
  const events: Array<Recorded> = [];
  const rows: Array<Row> = [];
  const queue: Array<ChatSdkQueueItem & { threadId: string }> = [];
  const calls: Array<string> = [];
  const failing = { waiting: false, context: false };
  const thread: ChatSdkThread = { id: threadId, projectId: 'project', providerId: provider, title: 'Tides', status: 'idle',
    createdAt: 1, updatedAt: 1, pinnedAt: null };
  let turn = 0;
  function record(type: string, data: unknown, turnId?: string) {
    const event: Recorded = { type, data, seq: events.length + 1, threadId, createdAt: Date.now(), ...(turnId && { scope: { kind: 'turn', turnId } }) };
    events.push(event);
    return event.seq;
  }
  function row(value: Row) {
    const base = { id: 'row-' + (rows.length + 1), threadId, createdAt: Date.now(), status: 'completed' };
    rows.push({ ...base, ...value });
  }
  /** The engine accepts an input and its turn starts. */
  function begin(input: ChatSdkQueueItem['content']) {
    const turnId = 'turn-' + ++turn;
    const requestId = 'request-' + turn;
    const seq = record('client/turn/requested', { requestId, input });
    const text = input[0]?.text ?? '';
    row({ kind: 'conversation', role: 'user', initiator: 'user', text, sourceSeqStart: seq, sourceSeqEnd: seq, turnId });
    record('turn/started', { clientRequestId: requestId }, turnId);
    record('turn/input/accepted', { clientRequestId: requestId }, turnId);
    thread.status = 'active';
    return turnId;
  }
  function finish({ status = 'completed', text, error }: Reply = {}) {
    const turnId = 'turn-' + turn;
    if (text) {
      const seq = record('item/completed', { item: { type: 'agentMessage', text } }, turnId);
      row({ kind: 'conversation', role: 'assistant', text, sourceSeqStart: seq, sourceSeqEnd: seq, turnId });
    }
    if (error) {
      const seq = record('system/error', { message: error }, turnId);
      row({ kind: 'system', systemKind: 'error', title: 'Agent error', detail: error, sourceSeqStart: seq, sourceSeqEnd: seq });
    }
    record('turn/completed', { status, ...(error && { error: { message: error } }) }, turnId);
    thread.status = status === 'failed' ? 'error' : 'idle';
  }
  function used(usedTokens: number, modelContextWindow = 1000, estimated = false) {
    record('thread/contextWindowUsage/updated', { contextWindowUsage: { usedTokens, modelContextWindow, estimated } }, 'turn-' + turn);
  }
  /** One question with SKAZ's receipt, its answer and the size the agent reports after it. */
  function answered(question: string, text: string, tokens?: number) {
    begin([{ type: 'text', text: question }, receiptReference(randomUUID())]);
    if (tokens !== undefined) { used(tokens); }
    finish({ text });
  }
  const threads: BbChatSdk['threads'] = {
    spawn: unsupported, search: unsupported, markRead: unsupported, pin: unsupported, unpin: unsupported, retry: unsupported,
    async update() { return thread; },
    async list() { return [thread]; },
    async get() { return { ...thread }; },
    async defaultExecutionOptions() { return null; },
    async stop() { calls.push('stop'); return { ok: true, status: 'idle' }; },
    async compact() {
      calls.push('compact');
      if (failing.context) { throw new Error('refused'); }
      const turnId = begin([{ type: 'text', text: '/compact' }]);
      const seq = record('item/started', { item: { type: 'contextCompaction' } }, turnId);
      row({ kind: 'system', systemKind: 'operation', operationKind: 'compaction', title: 'Compacting context', status: 'pending',
        sourceSeqStart: seq, sourceSeqEnd: seq, turnId });
      return { ok: true, progress: 'started' };
    },
    async send({ input, sendAt }) {
      if (sendAt !== undefined) {
        const item = { id: 'queued-' + (queue.length + 1), threadId, content: input, sendAt, updatedAt: 1, createdAt: 1 };
        queue.push(item);
        return { delivery: 'queued', queuedMessage: item };
      }
      calls.push('send ' + (input[0]?.type === 'text' ? input[0].text : ''));
      expect(input).toHaveLength(1);
      begin(input);
      return { delivery: 'sent' };
    },
    async timeline() { return { rows: [...rows], maxSeq: events.length, timelinePage: { olderCursor: null } }; },
    events: { async list({ types, order, limit, afterSeq = 0, beforeSeq = Infinity }) {
      const found = events.filter(event => types.some(type => type === event.type) && event.seq > afterSeq && event.seq < beforeSeq);
      return (order === 'asc' ? found : found.reverse()).slice(0, limit);
    } },
    interactions: { async list() { return []; } },
    queuedMessages: {
      async list() { return [...queue]; },
      async update({ queuedMessageId, input, sendAt }) {
        const item = queue.find(entry => entry.id === queuedMessageId);
        if (!item) { throw new Error('No such row'); }
        item.content = input;
        if (sendAt === null) { item.sendAt = null; }
        return item;
      },
      async send({ queuedMessageId }) {
        const index = queue.findIndex(entry => entry.id === queuedMessageId);
        const [item] = queue.splice(index, 1);
        calls.push('release ' + (item?.content[0]?.text ?? ''));
        return { delivery: 'sent' };
      },
      async delete({ queuedMessageId }) {
        queue.splice(queue.findIndex(entry => entry.id === queuedMessageId), 1);
        return { ok: true };
      },
    },
  };
  return { threads, thread, events, queue, calls, failing, begin, finish, used, answered, row, record };
}

function setup(provider: BbChatProvider = 'acp-opencode') {
  const native = engine(provider);
  const binding: BbChatBinding = { chat_id: 'chat', thread_id: 'native', project_id: 'project', host_id: 'host', provider_id: provider,
    scope: { kind: 'all' }, scope_revision: '1', archived_at_ms: null, title: 'Tides', model: null, library_id: 'lib' };
  const outbox = openBbChatOutbox(':memory:');
  closeLedger = outbox.close;
  const decisions = { pending: false };
  const bindings: BbChatBindings = {
    async find(id) { return id === 'chat' ? binding : null; },
    async list() { return [binding]; },
    bind: unsupported,
    async authorize() { native.calls.push('authorize'); },
    async hasPendingDecision() { return decisions.pending; },
    rules: () => RULES,
    async dispatched() {}, async archive() {}, async restore() {}, async resolveSources() { return []; },
  };
  const client = { threads: native.threads };
  const service = createBbChatService({ bindings, outbox, getSession: () =>
    ({ client, hostId: 'host', projectId: 'project', libraryId: 'lib', workspace: '/skaz-private' }) });
  const compact = () => service.dispatch({ op: 'compact', chatId: 'chat' });
  async function read() {
    const reply = await service.dispatch({ op: 'snapshot', chatId: 'chat' });
    if (reply.kind !== 'snapshot') { throw new Error('No snapshot: ' + JSON.stringify(reply)); }
    return reply.chat;
  }
  const send = (text: string) => service.dispatch({ op: 'send', requestId: randomUUID(), chatId: 'chat', context: {},
    input: { text, mentions: [], quotes: [], attachments: [] } });
  return { ...native, ...service, outbox, binding, decisions, compact, read, send };
}
const lines = (messages: Array<BbChatMessage>) => messages.flatMap(message => message.bbCompactions ?? []);
const code = (reply: BbChatResponse) => reply.kind === 'error' ? reply.code : reply.kind;

it('compacts an idle OpenCode chat through the engine and shows one line instead of the technical turn', async () => {
  const chat = setup();
  chat.answered('Why are there two tides a day?', 'The Moon pulls the near and the far side.', 830);
  expect(await chat.compact()).toEqual({ kind: 'done', delivery: 'sent' });
  expect(chat.calls).toEqual(['authorize', 'compact']);

  const during = await chat.read();
  expect(during).toMatchObject({ state: 'answering', compacting: true, canCompact: true });
  expect(during.messages.map(({ role, state }) => [role, state])).toEqual([['user', 'done'], ['assistant', 'done']]);
  expect(lines(during.messages)).toEqual([expect.objectContaining({ state: 'running', from: 83 })]);

  chat.record('thread/compacted', {}, 'turn-2');
  chat.finish();
  const after = await chat.read();
  expect(after.compacting).toBeUndefined();
  expect(after.messages).toHaveLength(2);
  expect(lines(after.messages)).toEqual([expect.objectContaining({ state: 'done', from: 83, auto: false })]);
  expect(lines(after.messages)[0]?.to).toBeUndefined();

  // The agent reports the new size with its next answer.
  chat.answered('And at the poles?', 'Almost none.', 210);
  expect(lines((await chat.read()).messages)).toEqual([expect.objectContaining({ state: 'done', from: 83, to: 21 })]);
});

it('shows no sizes when a short chat stays within the same percent', async () => {
  const chat = setup();
  chat.answered('One?', 'First.', 41);
  await chat.compact();
  chat.record('thread/compacted', {}, 'turn-2');
  chat.finish();
  chat.answered('Two?', 'Second.', 39);
  const [line] = lines((await chat.read()).messages);
  expect(line).toMatchObject({ state: 'done' });
  expect(line).not.toHaveProperty('from');
});

it('compacts Hermes with its own bare command and hides the command and its reply', async () => {
  const chat = setup('acp-hermes-agent');
  chat.answered('Why are there two tides a day?', 'The Moon pulls the near and the far side.');
  await chat.compact();
  expect(chat.calls).toEqual(['authorize', 'send /compress']);
  chat.finish({ text: 'Context compressed: 8 -> 6 messages\n~9,000 -> ~4,000 tokens' });
  const { messages } = await chat.read();
  expect(messages.map(message => message.role)).toEqual(['user', 'assistant']);
  expect(JSON.stringify(messages)).not.toMatch(/compress/iu);
  expect(lines(messages)).toEqual([expect.objectContaining({ state: 'done' })]);
});

it.each([
  ['Nothing to compress yet.', 'skipped'],
  ['Compression failed: 429 rate limit at /Users/me/.hermes', 'failed'],
  ['Compressed: 8 → 6 messages\nApprox request size: ~9,000 → ~4,000 tokens', 'done'],
])('reads what Hermes answered to the command: %s', async (text, state) => {
  const chat = setup('acp-hermes-agent');
  chat.answered('Why are there two tides a day?', 'The Moon pulls the near and the far side.');
  await chat.compact();
  chat.finish({ text });
  const [line] = lines((await chat.read()).messages);
  expect(line?.state).toBe(state);
  expect(line?.error ?? '').not.toContain('/Users/me');
});

it('refuses agents that were not checked, an empty chat, an open question and messages that already wait', async () => {
  const codex = setup('codex');
  codex.answered('Why are there two tides a day?', 'The Moon.');
  expect(code(await codex.compact())).toBe('BB_COMPACT_UNAVAILABLE');
  expect((await codex.read()).canCompact).toBeUndefined();
  closeLedger?.();

  const chat = setup();
  expect(code(await chat.compact())).toBe('BB_NOTHING_TO_COMPACT');
  chat.answered('Why are there two tides a day?', 'The Moon.');
  chat.decisions.pending = true;
  expect(code(await chat.compact())).toBe('BB_CHAT_WAITING');
  chat.decisions.pending = false;
  chat.queue.push({ id: 'waiting', threadId: 'native', content: [{ type: 'text', text: 'Next' }], sendAt: null, updatedAt: 1, createdAt: 1 });
  expect(code(await chat.compact())).toBe('BB_QUEUE_WAITING');
  chat.queue.length = 0;
  expect(chat.calls).toEqual([]);

  await chat.compact();
  chat.record('thread/compacted', {}, 'turn-2');
  chat.finish();
  expect(code(await chat.compact())).toBe('BB_NOTHING_TO_COMPACT');
});

it('waits for the current answer and then compacts once', async () => {
  const chat = setup();
  chat.begin([{ type: 'text', text: 'Why are there two tides a day?' }, receiptReference(randomUUID())]);
  expect(await chat.compact()).toEqual({ kind: 'done', delivery: 'queued' });
  await chat.settled('chat');
  expect(chat.calls).toEqual([]);
  chat.finish({ text: 'The Moon.' });
  await chat.settled('chat');
  expect(chat.calls).toEqual(['authorize', 'compact']);
  chat.record('thread/compacted', {}, 'turn-2');
  chat.finish();
  await chat.settled('chat');
  expect(chat.calls).toEqual(['authorize', 'compact']);
  expect(lines((await chat.read()).messages)).toEqual([expect.objectContaining({ state: 'done', auto: false })]);
});

it('compacts by itself at 80 % between answers, and not below, after a stop or on an estimate', async () => {
  const chat = setup();
  chat.answered('One?', 'First.', 790);
  await chat.settled('chat');
  chat.begin([{ type: 'text', text: 'Two?' }, receiptReference(randomUUID())]);
  chat.used(900, 1000, true);
  chat.finish({ text: 'Second.' });
  await chat.settled('chat');
  chat.begin([{ type: 'text', text: 'Three?' }, receiptReference(randomUUID())]);
  chat.used(900);
  chat.record('system/thread/interrupted', { reason: 'manual-stop' });
  chat.finish({ status: 'interrupted' });
  await chat.settled('chat');
  expect(chat.calls).toEqual([]);

  chat.answered('Four?', 'Fourth.', 810);
  await chat.settled('chat');
  expect(chat.calls).toEqual(['authorize', 'compact']);
  chat.record('thread/compacted', {}, 'turn-5');
  chat.finish();
  await chat.settled('chat');
  expect(chat.calls).toEqual(['authorize', 'compact']);
  expect(lines((await chat.read()).messages)).toEqual([expect.objectContaining({ state: 'done', auto: true, from: 81 })]);

  // Compacting again right away would not help: the summary itself fills the window.
  chat.answered('Five?', 'Fifth.', 805);
  await chat.settled('chat');
  chat.answered('Six?', 'Sixth.', 860);
  await chat.settled('chat');
  expect(chat.calls).toHaveLength(2);
  chat.answered('Seven?', 'Seventh.', 910);
  await chat.settled('chat');
  expect(chat.calls).toHaveLength(4);
});

it('sends the waiting message itself when compaction fails, says so and does not try again by itself', async () => {
  const chat = setup();
  chat.answered('One?', 'First.', 850);
  await chat.settled('chat');
  chat.queue.push({ id: 'waiting', threadId: 'native', content: [{ type: 'text', text: 'Next question' }], sendAt: null, updatedAt: 1, createdAt: 1 });
  chat.finish({ status: 'failed', error: '429 usage limit reached for key sk-private' });
  await chat.settled('chat');
  expect(chat.calls).toEqual(['authorize', 'compact', 'authorize', 'release Next question']);
  const { messages } = await chat.read();
  expect(messages.map(message => message.role)).toEqual(['user', 'assistant']);
  expect(lines(messages)).toEqual([expect.objectContaining({ state: 'failed', error: 'The agent reached its usage limit.' })]);
  chat.answered('Next question', 'Second.', 870);
  await chat.settled('chat');
  expect(chat.calls).toHaveLength(4);
});

it('leaves the waiting message alone when the user stops the compaction', async () => {
  const chat = setup();
  chat.answered('One?', 'First.', 300);
  await chat.compact();
  chat.queue.push({ id: 'waiting', threadId: 'native', content: [{ type: 'text', text: 'Next question' }], sendAt: null, updatedAt: 1, createdAt: 1 });
  chat.record('system/thread/interrupted', { reason: 'manual-stop' });
  chat.finish({ status: 'interrupted' });
  await chat.settled('chat');
  expect(chat.queue).toHaveLength(1);
  expect(lines((await chat.read()).messages)).toEqual([expect.objectContaining({ state: 'stopped' })]);
});

it('repeats SKAZ’s rules once, with the first message after a compaction', async () => {
  const chat = setup();
  chat.answered('One?', 'First.', 300);
  const carried = (index: number) => JSON.stringify(chat.queue[index]?.content).includes(RULES);
  await chat.send('Before');
  expect(carried(0)).toBe(false);
  chat.queue.length = 0;

  await chat.compact();
  expect(await chat.send('While it runs')).toMatchObject({ kind: 'sent' });
  const [item] = chat.queue;
  expect(carried(0)).toBe(true);
  expect(item?.content[0]).toMatchObject({ text: 'While it runs' });
  expect(item?.content.filter(part => part.text?.includes(RULES))).toEqual([expect.objectContaining({ visibility: 'agent-only' })]);
  chat.record('thread/compacted', {}, 'turn-2');
  chat.finish();
  chat.begin(item?.content ?? []);
  chat.finish({ text: 'Second.' });
  chat.queue.length = 0;
  await chat.send('After');
  expect(carried(0)).toBe(false);
});

it('also repeats the rules when the agent compacted by itself in the middle of an answer', async () => {
  const chat = setup();
  chat.begin([{ type: 'text', text: 'One?' }, receiptReference(randomUUID())]);
  const seq = chat.record('thread/compacted', {}, 'turn-1');
  chat.row({ kind: 'system', systemKind: 'operation', operationKind: 'compaction', title: 'Context compacted',
    sourceSeqStart: seq, sourceSeqEnd: seq, turnId: 'turn-1' });
  chat.finish({ text: 'First.' });
  expect(lines((await chat.read()).messages)).toEqual([expect.objectContaining({ state: 'done', auto: true })]);
  await chat.send('Next');
  expect(JSON.stringify(chat.queue[0]?.content)).toContain(RULES);
});

it('holds a message for a compaction that is just starting instead of refusing it', async () => {
  const chat = setup();
  chat.answered('One?', 'First.', 300);
  let release: (() => void) | undefined;
  const compact = chat.threads.compact;
  chat.threads.compact = async (input) => {
    await new Promise<void>(resolve => { release = resolve; });
    return compact?.(input) ?? { ok: true, progress: '' };
  };
  const starting = chat.compact();
  await vi.waitFor(() => { expect(release).toBeDefined(); });
  const sending = chat.send('Next');
  release?.();
  expect(await starting).toMatchObject({ kind: 'done' });
  expect(await sending).toMatchObject({ kind: 'sent' });
  expect(chat.queue).toHaveLength(1);
});

it('says in plain words that a compaction could not start', async () => {
  const chat = setup();
  chat.answered('One?', 'First.', 300);
  chat.failing.context = true;
  expect(await chat.compact()).toEqual({ kind: 'error', code: 'BB_CHAT_FAILED', message: 'Could not compact this chat. Try again.' });
});
