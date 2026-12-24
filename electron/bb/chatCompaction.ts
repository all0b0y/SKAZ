import type { BbChatMessage, BbChatProvider, BbCompaction } from '../../frontend/src/api/bbChat';
import { count, record, text } from './capabilityValues';
import { chatFailure, flattened } from './chatTimeline';
import { isCompaction } from './chatReceipts';
import type { ChatReceipts } from './chatReceipts';
import type { BbChatSdk, ChatSdkPrompt } from './chatSdk';

type Threads = BbChatSdk['threads'];
type State = BbCompaction['state'];

/** Agents whose compaction was checked live. Codex and Claude stay off until theirs is. */
export const canCompact = (provider: BbChatProvider) => provider === 'acp-opencode' || provider === 'acp-hermes-agent';
/** From this share of the window on, SKAZ compacts between answers without being asked. */
const FULL = 0.8;
/** Compacting again is worth it only after the chat has grown by this share of the window. */
const GROWN = 0.1;

/** Hermes ends the command's turn normally whatever happened. Only its reply tells. */
function hermesState(reply: string): State {
  if (/^(?:context )?compressed\b/iu.test(reply)) {return 'done';}
  return /^(?:nothing to compress|no changes)\b/iu.test(reply) ? 'skipped' : 'failed';
}

function operationState(status: unknown, title: unknown): State | undefined {
  if (status === 'error') {return 'failed';}
  if (status === 'interrupted') {return 'stopped';}
  if (status === 'pending') {return;}
  return typeof title === 'string' && /skipped/iu.test(title) ? 'skipped' : 'done';
}

/** A limit, a sign-in or the network, in SKAZ's own words. The agent's text may name files and accounts. */
function reasonOf(detail: unknown) {
  const { kind, message } = chatFailure(detail);
  return kind === 'other' ? 'The agent could not write the summary.' : message;
}

interface Found { seq: number; before: number; requested: boolean; state: State; error?: string }

/** Take the technical turns of compactions out of the timeline and report them apart from the messages. */
export function splitCompactions(rows: Array<unknown>, links: ChatReceipts | undefined, threadId: string, running: boolean) {
  const found: Array<Found> = [];
  const dropped = new Set<unknown>();
  const all = [...links?.questions.values() ?? []].sort((a, b) => a.seq - b.seq);
  for (const [index, request] of all.entries()) {
    if (!request.compaction) {continue;}
    const before = all[index + 1]?.seq ?? Infinity;
    // The engine files an error next to the turn, not always inside it.
    const own = rows.filter(value => {
      const row = record(value);
      const seq = count(row?.sourceSeqStart);
      return (request.turn && row?.turnId === request.turn.id) || (seq !== null && seq >= request.seq && seq < before);
    });
    for (const row of own) {dropped.add(row);}
    const inside = flattened(own, 1500, undefined, threadId);
    const operation = inside.filter(row => row.operationKind === 'compaction').at(-1);
    const reply = inside.flatMap(row => row.role === 'assistant' && typeof row.text === 'string' ? [row.text] : []).join('\n').trim();
    const terminal = request.turn?.terminal;
    let state: State;
    if (request.stopped || terminal === 'interrupted' || terminal === 'cancelled') {state = 'stopped';}
    else if (terminal === 'failed') {state = 'failed';}
    else if (terminal === 'done') {state = reply ? hermesState(reply) : operationState(operation?.status, operation?.title) ?? 'done';}
    // The request is recorded a moment before the engine reports the thread as busy.
    else {state = before === Infinity && (running || Date.now() - (request.createdAt ?? 0) < 10_000) ? 'running' : 'failed';}
    const reason = [request.turn?.error, operation?.detail, reply].find(value => typeof value === 'string' && value);
    found.push({ seq: request.seq, before, requested: true, state, ...(state === 'failed' && { error: reasonOf(reason) }) });
  }
  const kept = rows.filter(row => !dropped.has(row));
  // An agent may also compact by itself, in the middle of an answer.
  for (const row of flattened(kept, 1500, undefined, threadId)) {
    const seq = count(row.sourceSeqStart);
    if (row.operationKind !== 'compaction' || seq === null) {continue;}
    const state = operationState(row.status, row.title) ?? (running ? 'running' : 'stopped');
    found.push({ seq, before: all.find(request => request.seq > seq)?.seq ?? Infinity, requested: false, state,
      ...(state === 'failed' && { error: reasonOf(row.detail) }) });
  }
  return { rows: kept, compactions: found.sort((a, b) => a.seq - b.seq) };
}

const nested = (event: { parentToolCallId?: string; data: unknown }) => Boolean(event.parentToolCallId ?? record(event.data)?.parentToolCallId);

/** Whole percent of the window, only when the agent itself measured it. */
function fullness(data: unknown): number | undefined {
  const usage = record(record(data)?.contextWindowUsage);
  const used = count(usage?.usedTokens);
  const window = count(usage?.modelContextWindow);
  return usage?.estimated === false && used && window ? Math.min(100, Math.round(used / window * 100)) : undefined;
}

interface Sizes { from?: number; to?: number }
async function sizes(threads: Threads, threadId: string, seq: number, until: number | undefined): Promise<Sizes> {
  const types = ['thread/contextWindowUsage/updated'] as const;
  const [[last], later] = await Promise.all([
    threads.events.list({ threadId, order: 'desc', limit: 1, beforeSeq: seq, types }),
    threads.events.list({ threadId, order: 'asc', limit: 10, afterSeq: seq, beforeSeq: until, types }),
  ]);
  const from = fullness(last?.data);
  if (from === undefined) {return {};}
  const sizesAfter = later.flatMap(event => fullness(event.data) ?? []);
  const to = sizesAfter.find(value => value < from);
  // A short chat stays within the same percent. Two equal numbers would say that nothing happened.
  return to === undefined ? { ...(!sizesAfter.length && { from }) } : { from, to };
}

const settledSizes = new WeakMap<Threads, Map<string, Sizes>>();
/** Both numbers never change once known. Until the next answer reports the second one, ask again. */
async function knownSizes(threads: Threads, threadId: string, seq: number, until: number | undefined) {
  const known = settledSizes.get(threads) ?? new Map<string, Sizes>();
  settledSizes.set(threads, known);
  const key = threadId + ':' + seq;
  const cached = known.get(key);
  if (cached) {return cached;}
  const found = await sizes(threads, threadId, seq, until).catch((): Sizes => ({}));
  if (found.to !== undefined) {
    known.set(key, found);
    if (known.size > 256) {known.delete(known.keys().next().value ?? '');}
  }
  return found;
}

/** Put every compaction after the message it followed, so that it travels with the page of that message. */
export async function attachCompactions(threads: Threads, threadId: string, messages: Array<BbChatMessage>, compactions: Array<Found>,
  asked: (seq: number) => boolean) {
  for (const [index, { seq, state, requested, error }] of compactions.entries()) {
    const auto = !(requested && asked(seq));
    const owner = messages.filter(message => message.role !== 'system' && message.seq < seq).at(-1);
    if (!owner || (auto && state === 'skipped')) {continue;}
    const size = state === 'failed' || state === 'skipped' ? {} : await knownSizes(threads, threadId, seq, compactions[index + 1]?.seq);
    (owner.bbCompactions ??= []).push({ id: 'compaction-' + seq, state, auto, ...size, ...(error && { error }) });
  }
}

/** The newest request of a chat, when it is a compaction: where it stands and whether it has ended. */
export async function lastCompaction(threads: Threads, threadId: string): Promise<{ seq: number; state: State } | undefined> {
  const [request] = await threads.events.list({ threadId, order: 'desc', limit: 1, types: ['client/turn/requested'] });
  const seq = count(request?.seq);
  if (!request || seq === null || !isCompaction(record(request.data)?.input)) {return;}
  const events = await threads.events.list({ threadId, order: 'asc', limit: 100, afterSeq: seq,
    types: ['turn/completed', 'system/thread/interrupted', 'item/completed'] });
  let reply = '';
  for (const event of events) {
    const data = record(event.data);
    if (nested(event)) {continue;}
    if (event.type === 'system/thread/interrupted') {return { seq, state: 'stopped' };}
    if (event.type === 'item/completed') {
      const item = record(data?.item);
      if (item?.type === 'agentMessage') {reply += text(item.text) ?? '';}
    } else {
      const state = data?.status === 'completed' ? reply ? hermesState(reply.trim()) : 'done'
        : data?.status === 'failed' ? 'failed' : 'stopped';
      return { seq, state };
    }
  }
  return { seq, state: 'running' };
}

/** After a finished answer: is the context full enough, and did it grow since the last compaction? */
export async function needsCompaction(threads: Threads, threadId: string): Promise<boolean> {
  const [[ended], [usage], marks] = await Promise.all([
    threads.events.list({ threadId, order: 'desc', limit: 1, types: ['turn/completed', 'system/thread/interrupted'] }),
    threads.events.list({ threadId, order: 'desc', limit: 1, types: ['thread/contextWindowUsage/updated'] }),
    threads.events.list({ threadId, order: 'desc', limit: 20, types: ['client/turn/requested', 'thread/compacted'] }),
  ]);
  const now = fullness(usage?.data);
  if (record(ended?.data)?.status !== 'completed' || now === undefined || now < FULL * 100) {return false;}
  const last = marks.find(event => event.type === 'thread/compacted' || isCompaction(record(event.data)?.input))?.seq;
  if (last === undefined) {return true;}
  const [first] = await threads.events.list({ threadId, order: 'asc', limit: 1, afterSeq: last, types: ['thread/contextWindowUsage/updated'] });
  const after = fullness(first?.data);
  return after !== undefined && now - after >= GROWN * 100;
}

const RULES = 'SKAZ standing rules. The earlier messages of this chat were compacted. These rules apply in full and replace what a summary says about them.';

/** OpenCode and Hermes get SKAZ's rules once, inside the first message of their session, so a compaction takes them
 * away with it. Repeat them with the first message after one. The newest marks decide: rules sent since, or a compaction. */
export async function repeatedRules(threads: Threads, threadId: string, rules: string | undefined): Promise<ChatSdkPrompt | undefined> {
  if (!rules?.trim()) {return;}
  const marks = await threads.events.list({ threadId, order: 'desc', limit: 20, types: ['client/turn/requested', 'thread/compacted'] });
  for (const event of marks) {
    if (nested(event)) {continue;}
    const input = record(event.data)?.input;
    if (event.type === 'thread/compacted' || isCompaction(input)) {
      return { type: 'text', visibility: 'agent-only', text: `${RULES}\n<system_instructions>\n${rules}\n</system_instructions>` };
    }
    if (Array.isArray(input) && input.some(part => text(record(part)?.text, Infinity)?.startsWith(RULES))) {return;}
  }
  return undefined;
}
