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
  if (status === 'error' || status === 'failed') {return 'failed';}
  if (status === 'interrupted' || status === 'cancelled') {return 'stopped';}
  if (status === 'pending') {return;}
  if (status === 'skipped' || (typeof title === 'string' && /skipped|nothing to compact/iu.test(title))) {return 'skipped';}
  return 'done';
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
    else if (terminal === 'done') {state = finished(reply, operation);}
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

type EventReader = Pick<Threads, 'events'>;
type EventQuery = Parameters<Threads['events']['list']>[0];
type Events = Awaited<ReturnType<Threads['events']['list']>>;
const EVENT_PAGE = 100; // BB rejects larger requests.
const MARKS = ['client/turn/requested', 'thread/compacted'] as const;

function finished(reply: string, operation?: { status?: unknown; title?: unknown }) {
  return reply.trim() ? hermesState(reply.trim()) : operationState(operation?.status, operation?.title) ?? 'done';
}

function isRoot(event: Events[number]) {
  const data = record(event.data);
  return !event.parentToolCallId && !data?.parentToolCallId && !record(data?.item)?.parentToolCallId;
}

/** BB can fill a whole page with subturns. Move the cursor over them too. */
async function eventPage(threads: EventReader, query: EventQuery) {
  const {threadId, afterSeq = -1, beforeSeq = Infinity} = query;
  const rows = await threads.events.list(query);
  const events = rows.filter(event => (!event.threadId || event.threadId === threadId)
    && (event.seq === undefined || (event.seq > afterSeq && event.seq < beforeSeq)));
  const edge = count(rows.at(-1)?.seq);
  const more = rows.length >= query.limit;
  const next = more && edge !== null && edge > afterSeq && edge < beforeSeq ? edge : undefined;
  return {events, next, incomplete: more && next === undefined};
}

const largerPage = (limit: number) => Math.min(EVENT_PAGE, limit * 8);

export async function* rootEvents(threads: EventReader, threadId: string, types: EventQuery['types'],
  order: EventQuery['order'] = 'desc', afterSeq?: number, beforeSeq?: number, limit = EVENT_PAGE) {
  for (;;) {
    const {events, next} = await eventPage(threads, { threadId, types, limit, order,
      ...(afterSeq !== undefined && {afterSeq}), ...(beforeSeq !== undefined && {beforeSeq}) });
    for (const event of events) {
      if (isRoot(event)) {yield event;}
    }
    if (next === undefined) {return;}
    if (order === 'asc') {afterSeq = next;} else {beforeSeq = next;}
    limit = largerPage(limit);
  }
}

export async function firstRoot(threads: EventReader, threadId: string, types: EventQuery['types'],
  order: EventQuery['order'] = 'desc', afterSeq?: number, beforeSeq?: number) {
  for await (const event of rootEvents(threads, threadId, types, order, afterSeq, beforeSeq)) {return event;}
}

/** Whole percent of the window, only when the agent itself measured it. */
function fullness(data: unknown): number | undefined {
  const usage = record(record(data)?.contextWindowUsage);
  const used = count(usage?.usedTokens);
  const window = count(usage?.modelContextWindow);
  return usage?.estimated === false && used && window ? Math.min(100, Math.round(used / window * 100)) : undefined;
}

interface Sizes { from?: number; to?: number }
async function sizes(threads: Threads, threadId: string, seq: number, until: number | undefined) {
  const types = ['thread/contextWindowUsage/updated'] as const;
  const [last, later] = await Promise.all([
    firstRoot(threads, threadId, types, 'desc', undefined, seq),
    threads.events.list({ threadId, order: 'asc', limit: 10, afterSeq: seq, beforeSeq: until, types }),
  ]);
  const from = fullness(last?.data);
  if (from === undefined) {return {value: {}, measured: false};}
  const sizesAfter = later.flatMap(event => event.parentToolCallId || record(event.data)?.parentToolCallId ? [] : fullness(event.data) ?? []);
  const to = sizesAfter.find(value => value < from);
  // A short chat stays within the same percent. Two equal numbers would say that nothing happened.
  const value: Sizes = to === undefined ? { ...(!sizesAfter.length && { from }) } : { from, to };
  return {value, measured: sizesAfter.length > 0};
}

const settledSizes = new WeakMap<Threads, Map<string, Sizes>>();
/** Equal percentages are deliberately hidden but are still a finished measurement. */
async function knownSizes(threads: Threads, threadId: string, seq: number, until: number | undefined, state: State) {
  const known = settledSizes.get(threads) ?? new Map<string, Sizes>();
  settledSizes.set(threads, known);
  const key = threadId + ':' + seq;
  const cached = known.get(key);
  if (cached) {return cached;}
  const found = await sizes(threads, threadId, seq, until).catch(() => undefined);
  if (!found) {return {};}
  if (until !== undefined || (state === 'done' && found.measured)) {
    known.set(key, found.value);
    if (known.size > 256) {known.delete(known.keys().next().value ?? '');}
  }
  return found.value;
}

/** Put every compaction after the message it followed, so that it travels with the page of that message. */
export async function attachCompactions(threads: Threads, threadId: string, messages: Array<BbChatMessage>, compactions: Array<Found>,
  asked: (seq: number) => boolean) {
  for (const [index, { seq, state, requested, error }] of compactions.entries()) {
    const auto = !(requested && asked(seq));
    const owner = messages.filter(message => message.role !== 'system' && message.seq < seq).at(-1);
    if (!owner || (auto && state === 'skipped')) {continue;}
    const size = state === 'failed' || state === 'skipped' || state === 'stopped' ? {} :
      await knownSizes(threads, threadId, seq, compactions[index + 1]?.seq, state);
    (owner.bbCompactions ??= []).push({ id: 'compaction-' + seq, state, auto, ...size, ...(error && { error }) });
  }
}

export async function compactionOutcome(threads: EventReader, threadId: string, seq: number): Promise<State> {
  let reply = '';
  let operation;
  for await (const event of rootEvents(threads, threadId,
    ['turn/completed', 'system/thread/interrupted', 'item/completed', 'thread/compacted', 'client/turn/requested'], 'asc', seq)) {
    const data = record(event.data);
    if (event.type === 'thread/compacted') {return 'done';}
    if (event.type === 'client/turn/requested') {return 'failed';}
    if (event.type === 'system/thread/interrupted') {return 'stopped';}
    if (event.type === 'item/completed') {
      const item = record(data?.item);
      if (item?.type === 'agentMessage' && reply.length < 256) {reply += text(item.text, Infinity)?.slice(0, 256) ?? '';}
      if (item?.type === 'contextCompaction') {operation = { status:item.status, title:item.title };}
    } else if (event.type === 'turn/completed') {
      return data?.status === 'completed' ? finished(reply, operation) : data?.status === 'failed' ? 'failed' : 'stopped';
    }
  }
  return 'running';
}

export async function latestRequest(threads: EventReader, threadId: string) {
  const request = await firstRoot(threads, threadId, ['client/turn/requested']);
  const seq = count(request?.seq);
  const previous = seq !== null && isCompaction(record(request?.data)?.input)
    ? {seq, state: await compactionOutcome(threads, threadId, seq)} : undefined;
  return {request, previous};
}

export async function lastCompaction(threads: Threads, threadId: string) {
  return (await latestRequest(threads, threadId)).previous;
}

/** The first ordinary request consumes a successful reset, including a
 * provider-initiated one. A stopped or skipped command consumes nothing. */
export async function pendingContextReset(threads: EventReader, threadId: string) {
  for await (const event of rootEvents(threads, threadId, MARKS, 'desc', undefined, undefined, 1)) {
    if (event.type === 'thread/compacted') {return count(event.seq);}
    if (event.type !== 'client/turn/requested') {continue;}
    if (!isCompaction(record(event.data)?.input)) {return null;}
    const seq = count(event.seq);
    if (seq !== null && await compactionOutcome(threads, threadId, seq) === 'done') {return seq;}
  }
  return null;
}

export async function changedContext(threads: EventReader, threadId: string, seq: number) {
  const state = await compactionOutcome(threads, threadId, seq);
  return state === 'done' || state === 'running';
}

/** After a finished answer: is the context full enough, and did it grow since the last compaction? */
export async function needsCompaction(threads: Threads, threadId: string): Promise<boolean> {
  const [ended, usage] = await Promise.all([
    firstRoot(threads, threadId, ['turn/completed', 'system/thread/interrupted']),
    firstRoot(threads, threadId, ['thread/contextWindowUsage/updated']),
  ]);
  const now = fullness(usage?.data);
  if (record(ended?.data)?.status !== 'completed' || now === undefined || now < FULL * 100) {return false;}
  for await (const mark of rootEvents(threads, threadId, ['client/turn/requested', 'thread/compacted'])) {
    if (mark.seq === undefined) {continue;}
    if (mark.type !== 'thread/compacted') {
      if (!isCompaction(record(mark.data)?.input)) {continue;}
      if (!await changedContext(threads, threadId, mark.seq)) {
        // Nothing was freed. Measure growth from the usage at the attempt,
        // without rounding to the whole percentages shown in the UI.
        const prior = await firstRoot(threads, threadId, ['thread/contextWindowUsage/updated'], 'desc', undefined, mark.seq);
        const before = count(record(record(prior?.data)?.contextWindowUsage)?.usedTokens);
        const used = count(record(record(usage?.data)?.contextWindowUsage)?.usedTokens);
        return fullness(prior?.data) !== undefined && before !== null && used !== null && used - before >= before * GROWN;
      }
    }
    const first = await firstRoot(threads, threadId, ['thread/contextWindowUsage/updated'], 'asc', mark.seq);
    const after = fullness(first?.data);
    return after !== undefined && now - after >= GROWN * 100;
  }
  return true;
}

const RULES = 'SKAZ standing rules. The earlier messages of this chat were compacted. These rules apply in full and replace what a summary says about them.';

interface RulesCheck { through: number; repeat: boolean }
interface RuleSession { client: BbChatSdk; libraryId: string; hostId: string; projectId: string }
const checkedRules = new WeakMap<Threads, { client?: BbChatSdk; scope: string; entries: Map<string, RulesCheck> }>();
const START_OR_STOP = ['system/thread/interrupted', 'turn/started'] as const;
const PAUSE = [...START_OR_STOP, 'client/turn/requested'] as const;
const RELEASE = [...START_OR_STOP, ...MARKS] as const;

function ruleHistory(threads: Threads, session?: RuleSession) {
  const scope = JSON.stringify([session?.libraryId, session?.hostId, session?.projectId]);
  const known = checkedRules.get(threads);
  if (known && known.client === session?.client && known.scope === scope) {return known.entries;}
  const entries = new Map<string, RulesCheck>();
  checkedRules.set(threads, {client: session?.client, scope, entries});
  return entries;
}

/** BB resumes automatic delivery only after a root turn starts following a request. */
function pausedAfterStop(events: Events, threadId: string, started: boolean, includesRequests: boolean) {
  for (const event of events) {
    if (event.threadId !== threadId) {continue;}
    if (event.type === 'system/thread/interrupted') {
      return {started, resume: record(event.data)?.reason === 'manual-stop'};
    }
    if (event.type === 'turn/started' && !event.parentToolCallId) {
      // Continue from this start to include the request just before it.
      if (!includesRequests) {return {started: true, beforeSeq: event.seq};}
      started = true;
    }
    if (started && event.type === 'client/turn/requested') {return {started, resume: false};}
  }
  return {started};
}

/** Authorization can stop the thread or replace its rules. Read the fresh tail once
 * for both decisions, even if compose already checked for a context reset. */
export async function beforeRelease(threads: Threads, threadId: string, rules: string | undefined,
  checkPause: boolean, session?: RuleSession) {
  let resume = checkPause ? undefined : false;
  let repeat = rules?.trim() ? undefined : false;
  const history = ruleHistory(threads, session);
  const known = history.get(threadId);
  let through: number | undefined;
  let stable = true;
  let started = false;
  let beforeSeq: number | undefined;
  let limit = checkPause ? 2 : 1; // A request and, for the queue, its turn/started.
  while (resume === undefined || repeat === undefined) {
    // Until a turn starts, its request cannot unpause the queue. Older logs
    // can contain many requests with no start at all.
    const pauseTypes = beforeSeq !== undefined && !started ? START_OR_STOP : PAUSE;
    const types = resume !== undefined ? MARKS : repeat !== undefined ? pauseTypes : RELEASE;
    // Only narrow the search after seeing the head of this log and resolving Stop.
    const afterSeq = resume !== undefined && stable && known && through !== undefined && through > known.through
      ? known.through : undefined;
    const page = await eventPage(threads, {threadId, types, order: 'desc', limit, beforeSeq, afterSeq});
    let next = page.next;
    if (resume === undefined) {
      const pause = pausedAfterStop(page.events, threadId, started, types !== START_OR_STOP);
      started = pause.started;
      resume = pause.resume;
      next = pause.beforeSeq ?? next;
    }
    for (const event of page.events) {
      if (repeat !== undefined) {break;}
      if ((event.type !== 'client/turn/requested' && event.type !== 'thread/compacted') || !isRoot(event)) {continue;}
      const seq = count(event.seq);
      if (seq === null) {stable = false;}
      else {through ??= seq;}
      const input = record(event.data)?.input;
      if (event.type === 'thread/compacted') {repeat = true;}
      else if (isCompaction(input) && seq !== null) {
        const state = await compactionOutcome(threads, threadId, seq);
        if (state === 'running') {stable = false;}
        if (state === 'done' || state === 'running') {repeat = true;}
      } else if (Array.isArray(input) && input.some(part => text(record(part)?.text, Infinity)?.startsWith(RULES))) {
        repeat = false;
      }
      if (stable && known?.through === seq) {repeat ??= known.repeat;}
    }
    if (page.incomplete) {stable = false;}
    if (next === undefined) {
      if (stable && afterSeq !== undefined) {repeat ??= known?.repeat;}
      break;
    }
    beforeSeq = next;
    limit = largerPage(limit);
  }
  // Only record a completed scan. A running command can finish without a new request.
  if (stable && through !== undefined) {
    history.set(threadId, {through, repeat: !!repeat});
    if (history.size > 128) {history.delete(history.keys().next().value ?? '');}
  }
  const prompt: ChatSdkPrompt | undefined = repeat
    ? { type: 'text', visibility: 'agent-only', text: `${RULES}\n<system_instructions>\n${rules}\n</system_instructions>` }
    : undefined;
  return {resume: !!resume, rules: prompt};
}

/** OpenCode and Hermes need the current rules once after a compaction. */
export async function repeatedRules(threads: Threads, threadId: string, rules: string | undefined, session?: RuleSession) {
  return (await beforeRelease(threads, threadId, rules, false, session)).rules;
}
