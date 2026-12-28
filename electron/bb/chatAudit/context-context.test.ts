// @vitest-environment node

import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { BbChatProvider } from '../../../frontend/src/api/bbChat';
import { attachCompactions, needsCompaction, repeatedRules } from '../chatCompaction';
import { continuationPreview } from '../chatContinuation';
import { openBbChatOutbox } from '../chatOutbox';
import type { BbChatBinding, BbChatBindings } from '../chatBindings';
import { createBbChatService } from '../chatService';
import { receiptReference } from '../chatReceipts';
import type { BbChatSdk, ChatSdkPrompt, ChatSdkQueueItem, ChatSdkThread } from '../chatSdk';
import { skazMcpGrantChange, writeSkazMcpGrant } from '../grants';
import { readBbUsage } from '../usage';
// @ts-expect-error The plugin is plain JavaScript.
import skazPlugin from '../../../integrations/bb-plugin-skaz/server.mjs';
import { fake } from './fakes';

const plugin = fake<(bb: any) => void>(skazPlugin);
type Hook = (context: any) => any;
const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const close of cleanup.splice(0)) {close();}
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const threadId = 'thread-context';
const chatId = 'chat-context';
const completed = 'turn/completed';
const measured = 'thread/contextWindowUsage/updated';
const asked = 'client/turn/requested';
const compacted = 'thread/compacted';
const size = (usedTokens: number, estimated = false) => ({ usedTokens, modelContextWindow: 1000, estimated });
const usageEvent = (value: number, estimated = false) => ({ contextWindowUsage: size(value, estimated) });
type Reading = { types: Array<string>; limit: number; order: string; afterSeq?: number; beforeSeq?: number };
type Frame = { type: string; seq: number; data: any; threadId: string; createdAt: number; parentToolCallId?: string };
const command = { input: [{ type: 'text', text: '/compress' }] };

function ledger(provider: BbChatProvider = 'acp-hermes-agent') {
  const events: Array<Frame> = [];
  const queue = new Map<string, ChatSdkQueueItem & { threadId: string }>();
  const calls: Array<string> = [];
  const thread: ChatSdkThread = {
    id: threadId, projectId: 'project', providerId: provider, title: 'Context', status: 'idle',
    createdAt: 1, updatedAt: 1, pinnedAt: null,
  };
  function append(type: string, data: any = {}, nested = false) {
    const event: Frame = { type, data, seq: events.length + 1, threadId, createdAt: Date.now() };
    if (nested) { event.parentToolCallId = 'child'; }
    events.push(event);
  }
  const threads = fake<BbChatSdk['threads']>({
    async get() { calls.push('thread/get'); return { ...thread }; },
    events: { async list({ types, limit, order, afterSeq = 0, beforeSeq = Infinity }: Reading) {
      calls.push('events/' + types.join(','));
      const rows = events.filter(e => types.includes(e.type) && e.seq > afterSeq && e.seq < beforeSeq);
      return (order === 'asc' ? rows : rows.reverse()).slice(0, limit);
    } },
    async send({ input, sendAt }: any) {
      calls.push('thread/send');
      if (sendAt === undefined) { append(asked, { input }); return { delivery: 'sent' }; }
      const row = { id: 'queue-' + randomUUID(), threadId, content: input, sendAt, updatedAt: 1, createdAt: 1 };
      queue.set(row.id, row);
      return { delivery: 'queued', queuedMessage: row };
    },
    queuedMessages: {
      async list() { calls.push('queue/list'); return [...queue.values()]; },
      async update({ queuedMessageId, input, sendAt }: any) {
        calls.push('queue/update');
        const row = queue.get(queuedMessageId)!;
        row.content = input;
        if (sendAt === null) {row.sendAt = null;}
        return row;
      },
    },
  });
  function drain(): Array<ChatSdkPrompt> {
    const row = [...queue.values()].find(value => value.sendAt === null);
    if (!row) {throw new Error('No released input');}
    queue.delete(row.id);
    append(asked, { input: row.content });
    return fake(row.content);
  }
  return { threads, events, calls, append, drain, thread };
}

function serviceFor(book: ReturnType<typeof ledger>, bindingsPatch: Partial<BbChatBindings>, reuseLog?: ReturnType<typeof openBbChatOutbox>,
  beforePrompt?: () => Promise<void>) {
  const binding: BbChatBinding = {
    chat_id: chatId, thread_id: threadId, project_id: 'project', host_id: 'host', provider_id: fake<BbChatProvider>(book.thread.providerId),
    scope: { kind: 'all' }, scope_revision: '1', archived_at_ms: null, title: 'Context', model: null, library_id: 'lib',
  };
  const log = reuseLog ?? openBbChatOutbox(':memory:');
  if (!reuseLog) {cleanup.push(log.close);}
  const bindings = fake<BbChatBindings>({
    async find(id: string) { book.calls.push('backend/find'); return id === chatId ? binding : null; },
    async authorize() { book.calls.push('backend/authorize'); },
    async hasPendingDecision() { book.calls.push('backend/pending'); return false; },
    ...bindingsPatch,
  });
  const session = { client: { threads: book.threads }, hostId: 'host', projectId: 'project', libraryId: 'lib', workspace: '/synthetic' };
  return createBbChatService({ bindings, outbox: log, getSession: () => session, beforePrompt });
}

function textOf(part: ChatSdkPrompt): string {
  return part.type === 'text' ? part.text : '';
}


it('keeps the last measured size when Hermes fails its compression command', async () => {
  const book = ledger();
  book.append(measured, usageEvent(831));
  book.append(asked, command);
  book.append('item/completed', { item: { type: 'agentMessage', text: 'Compression failed.' } });
  book.append(completed, { status: 'completed' });
  const view = await readBbUsage({ events: fake(book.threads.events), async context() { return { usage: size(831) }; } }, threadId);
  expect(view.context).toEqual({ usedTokens: 831, windowTokens: 1000 });
  expect(view.compacted).toBeUndefined();
});

it('does not append the standing rules after an unsuccessful compression', async () => {
  const book = ledger();
  book.append(asked, command);
  book.append('item/completed', { item: { type: 'agentMessage', text: 'Nothing to compress yet.' } });
  book.append(completed, { status: 'completed' });
  const rules = 'Keep the citations. '.repeat(800);
  const repeat = await repeatedRules(book.threads, threadId, rules);
  expect(repeat ? textOf(repeat).length : 0).toBe(0);
});

it('keeps chat-wide totals when the latest token event belongs to a subturn', async () => {
  const book = ledger();
  book.append('thread/tokenUsage/updated', { tokenUsage: { total: { inputTokens: 3900 }, last: { inputTokens: 830 } } });
  book.append('thread/tokenUsage/updated', { tokenUsage: { total: { inputTokens: 1220 }, last: { inputTokens: 220 } } }, true);
  const view = await readBbUsage({ events: fake(book.threads.events), async context() { return { usage: size(550) }; } }, threadId);
  expect(view.total?.input).toBe(3900);
  expect(view.last?.input).toBe(830);
});

it('ignores a specialist subturn when deciding whether the parent context is full', async () => {
  const book = ledger();
  book.append(measured, usageEvent(410));
  book.append(measured, usageEvent(910), true);
  book.append(completed, { status: 'completed' }, true);
  book.append(completed, { status: 'completed' });
  const auto = await needsCompaction(book.threads, threadId);
  expect(auto).toBe(false);
});

it('remembers compaction after 21 ordinary turns with no growth', async () => {
  const book = ledger();
  book.append(compacted);
  for (let i = 0; i < 21; i++) {
    book.append(asked, { input: [{ type: 'text', text: 'Short question.' }] });
    book.append(measured, usageEvent(844));
    book.append(completed, { status: 'completed' });
  }
  const auto = await needsCompaction(book.threads, threadId);
  expect(auto).toBe(false);
});

it('does not start the same failed compaction again after every answer', async () => {
  const book = ledger();
  book.append(measured, usageEvent(850));
  book.append(asked, command);
  book.append('item/completed', { item: { type: 'agentMessage', text: 'Compression failed.' } });
  book.append(completed, { status: 'completed' });
  for (const [size, wanted] of [[851, false], [852, false], [960, true]] as const) {
    book.append(asked, { input: [{ type: 'text', text: 'Next question.' }] });
    book.append(measured, usageEvent(size));
    book.append(completed, { status: 'completed' });
    expect(await needsCompaction(book.threads, threadId)).toBe(wanted);
  }
});

it('keeps the manual compact request across a restart while the current answer is still in flight', async () => {
  const book = ledger();
  const log = openBbChatOutbox(':memory:');
  cleanup.push(log.close);
  const before = serviceFor(book, {}, log);
  book.thread.status = 'active';
  book.append(asked, { input: [{ type: 'text', text: 'Summarize the first paragraph.' }] });
  expect(await before.dispatch({ op: 'compact', chatId })).toMatchObject({ kind: 'done', delivery: 'queued' });
  const after = serviceFor(book, {}, log);
  book.thread.status = 'idle';
  book.append(measured, usageEvent(399));
  book.append(completed, { status: 'completed' });
  await after.settled(chatId);
  const commands = book.events.filter(event => event.type === asked && event.data.input?.[0]?.text === '/compress').length;
  expect(commands).toBe(1);
});

it('keeps a deferred prompt pending during an account change', async () => {
  const book = ledger();
  const gate = vi.fn(async (): Promise<void> => {throw new Error('account changes pending');});
  const service = serviceFor(book, {}, undefined, gate);
  book.thread.status = 'active';
  book.append(asked, {input: [{type:'text',text:'Question'}]});
  expect(await service.dispatch({op:'compact',chatId})).toMatchObject({delivery:'queued'});
  book.thread.status = 'idle';
  book.append(completed, {status:'completed'});
  await service.settled(chatId);
  expect(gate).toHaveBeenCalledOnce();
  expect(book.calls).not.toContain('thread/send');
  gate.mockResolvedValueOnce(undefined);
  await service.settled(chatId);
  expect(book.calls).toContain('thread/send');
});

it('reads the same latest request once before idle manual compression', async () => {
  const book = ledger();
  const service = serviceFor(book, {});
  book.append(asked, { input: [{ type: 'text', text: 'Short question.' }] });
  book.append(completed, { status: 'completed' });
  const result = await service.dispatch({ op: 'compact', chatId });
  expect(result).toMatchObject({ kind: 'done', delivery: 'sent' });
  const count = book.calls.slice(0, book.calls.indexOf('thread/send')).filter(call => call === 'events/client/turn/requested').length;
  expect(count).toBe(1);
});

it('keeps the approved continuation version when only the bb cursor advances', () => {
  const binding = fake<BbChatBinding>({ library_id: 'lib', chat_id: chatId, thread_id: threadId, scope_revision: '1' });
  const message = { id: 'one', role: 'assistant', state: 'done', parts: [{ type: 'text', text: 'Use the prior result.' }] };
  const page = (cursor: number) => fake<Parameters<typeof continuationPreview>[1]>({ chat: { cursor, messages: [message] } });
  const before = continuationPreview(binding, page(40));
  const after = continuationPreview(binding, page(41));
  expect(after.text).toBe(before.text);
  expect(after.version === before.version).toBe(true);
});

it('does not request the two sizes of a closed annotation again on every snapshot', async () => {
  const book = ledger();
  book.append(measured, usageEvent(843));
  book.append(compacted);
  book.append(measured, usageEvent(841));
  book.append(compacted);
  for (let refresh = 0; refresh < 8; refresh++) {
    const messages = fake<Parameters<typeof attachCompactions>[2]>([{ id: 'answer', seq: 1, role: 'assistant' }]);
    await attachCompactions(book.threads, threadId, messages, [
      { seq: 2, before: 4, state: 'done', requested: true },
      { seq: 4, before: Infinity, state: 'failed', requested: true },
    ], () => true);
  }
  expect(book.calls.length).toBe(2);
});

it('expires only the local record format and measures the plugin contribution on a pure renewal', () => {
  const root = mkdtempSync(join(tmpdir(), 'skaz-probe-renew-'));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const clock = vi.spyOn(Date, 'now').mockReturnValue(10_000);
  const grant = { threadId, projectId: 'project', hostId: 'host', providerId: 'acp-hermes-agent' as const,
    port: 8765, grant: 'A'.repeat(43), dispatchKey: 'B'.repeat(43), instructions: 'Example standing rules.', expiresAtMs: 1_210_000 };
  let config!: Hook;
  let mcp!: Hook;
  plugin({ server: { experimental_dataDir: root }, agents: {
    configure: (fn: Hook) => { config = fn; }, experimental_contributeMcpServers: (fn: Hook) => { mcp = fn; },
  }, experimental_hooks: { on() {} } });
  const context = { thread: { id: threadId, projectId: 'project' }, project: { id: 'project' }, host: { id: 'host' }, provider: { id: grant.providerId } };
  writeSkazMcpGrant(root, grant);
  const before = JSON.stringify([config(context), mcp(context)]);
  expect(mcp(context)).toHaveLength(1);
  const next = { ...grant, expiresAtMs: grant.expiresAtMs + 60_000 };
  expect(skazMcpGrantChange(root, next)).toBe('none');
  expect(writeSkazMcpGrant(root, next)).toBe(false);
  const after = JSON.stringify([config(context), mcp(context)]);
  expect(after).toBe(before);
  clock.mockReturnValue(next.expiresAtMs + 1);
  expect(mcp(context)).toBeNull();
});

const nextInput = () => ({ blocks: [{ type: 'text', text: 'Synthetic follow-up' }, receiptReference(randomUUID())] });
it('continues draining an authorized queue after dispatch extended its backend grant', async () => {
  const root = mkdtempSync(join(tmpdir(), 'skaz-probe-queue-'));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const clock = vi.spyOn(Date, 'now').mockReturnValue(1000);
  const tokenLife = 20 * 60 * 1000;
  const initialExpiry = Date.now() + tokenLife;
  let actualExpiry = initialExpiry;
  const grant = { threadId, projectId: 'project', hostId: 'host', providerId: 'acp-hermes-agent' as const,
    port: 8765, grant: 'A'.repeat(43), dispatchKey: 'B'.repeat(43), expiresAtMs: initialExpiry };
  let dispatch!: (context: any) => Promise<{ action: string }>;
  plugin({ server: { experimental_dataDir: root }, agents: { configure() {}, experimental_contributeMcpServers() {} },
    experimental_hooks: { on(_name: string, fn: typeof dispatch) { dispatch = fn; } } });
  writeSkazMcpGrant(root, grant);
  const Backend = vi.fn(async () => {
    actualExpiry = Date.now() + tokenLife;
    return new Response(null, { status: 204 });
  });
  vi.stubGlobal('fetch', Backend);
  const context = { thread: { id: threadId, projectId: 'project', status: 'idle' }, project: { id: 'project' }, host: { id: 'host' },
    requestedExecution: { providerId: grant.providerId }, queuedMessages: [] };
  clock.mockReturnValue(initialExpiry - 60_000);
  expect((await dispatch({ ...context, input: nextInput() })).action).toBe('proceed');
  clock.mockReturnValue(initialExpiry + 1000);
  const next = await dispatch({ ...context, input: nextInput() });
  expect(actualExpiry).toBeGreaterThan(Date.now());
  expect(next.action).toBe('proceed');
});
