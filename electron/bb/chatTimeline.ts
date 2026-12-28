import { createHash } from 'node:crypto';
import type { KbFailure } from '../../frontend/src/api/kb/types.gen';
import { citationProse, finishedProse } from '../../frontend/src/api/bbFences';
import { planChangeNote, planQuestion } from '../../frontend/src/api/bbPlan';
import { bbAssistantMessageId as assistantMessageId } from '../../frontend/src/api/bbCanvas';
import type { BbChatMessage } from '../../frontend/src/api/bbChat';
import type { KbCitation, KbMessage, KbMessagePart, KbToolPart } from '../../frontend/src/api/kb/types.gen';
import { libraryAction, normalizeSkazToolName } from './materialActivity';
import { record as fields, text as plainText } from './capabilityValues';

export interface BbSourceRef { material_id: string; seg: number; quote?: string }
export interface BbAnswerInput { id: string; text: string; aliases?: Array<string> }
export interface BbAnswerPresentation { id: string; parts: Array<KbMessagePart>; savedPageId: string | null }
interface ProjectionOptions {
  failures?: ReadonlyMap<string, KbFailure>;
  warn?: (message: string) => void;
  engine: KbMessage['engine'];
  model: string | null;
  live: boolean;
  threadId?: string;
  beforePartialTurnId?: string;
  turnOutcomes?: ReadonlyMap<string, KbMessage['state']>;
  /** Only later requests accepted into the same native turn (Send now). */
  inputBoundaries?: ReadonlyMap<string, ReadonlyArray<{accepted:number; inputSeq:number}>>;
  completedAnswerTurns?: ReadonlySet<string>;
  /** Internal projection only, before the backend rechecks the exact original tokens. */
  preserveSourceTokens?: boolean;
  resolveSources: (refs: Array<BbSourceRef>) => Promise<Array<KbCitation>>;
  resolveAnswerParts?: (answers: Array<BbAnswerInput>) => Promise<ReadonlyArray<BbAnswerPresentation>>;
}

interface RawTimelineRow {
  steps?: unknown;
  command?: unknown;
  id?: unknown;
  children?: unknown;
  kind?: unknown;
  role?: unknown;
  initiator?: unknown;
  text?: unknown;
  createdAt?: unknown;
  startedAt?: unknown;
  completedAt?: unknown;
  durationMs?: unknown;
  phase?: unknown;
  model?: unknown;
  sourceSeqStart?: unknown;
  sourceSeqEnd?: unknown;
  threadId?: unknown;
  systemKind?: unknown;
  detail?: unknown;
  title?: unknown;
  operationKind?: unknown;
  workKind?: unknown;
  toolName?: unknown;
  toolArgs?: unknown;
  queries?: unknown;
  callId?: unknown;
  status?: unknown;
  approvalStatus?: unknown;
  turnId?: unknown;
}

function record(value: unknown): value is RawTimelineRow {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export const isReservation = (value: string) => /^\[SKAZ reserved request: [0-9a-f-]{36}\]$/iu.test(value);
// bb also represents an old system/manager/user_message as an assistant row.
const legacyManagerMessage = (id: string) => /:assistant:legacy:\d+$/u.test(id);
export { assistantMessageId };
const refKey = ({ material_id, seg, quote }: BbSourceRef) => JSON.stringify([material_id, seg, quote]);

interface CitationMatch {
  ref: BbSourceRef;
  start: number;
  end: number;
}

function refs(text: string): Array<CitationMatch> {
  const matches: Array<CitationMatch> = [];
  const pattern = /⟦m:(mat-[a-zA-Z0-9_-]{1,96}):(?:seg-)?([1-9]\d{0,8})(?:\|([^⟦⟧\r\n]{0,4000}))?⟧|\b(mat-[a-zA-Z0-9_-]{1,96}):seg-([1-9]\d{0,7})\b/gu;
  for (const match of citationProse(text).matchAll(pattern)) {
    const id = match[1] ?? match[4];
    const quote = match[3]?.trim().replaceAll(/^["“”«»']+|["“”«»']+$/gu, '').trim();
    if (id) {
      matches.push({ ref: { material_id: id, seg: Number(match[2] ?? match[5]), ...(quote && { quote }) },
        start: match.index, end: match.index + match[0].length });
    }
  }
  return matches;
}

function inlineSources(text: string, matches: Array<CitationMatch>, available: Map<string, KbCitation>): Array<KbMessagePart> {
  const parts: Array<KbMessagePart> = [];
  let start = 0;
  for (const match of matches) {
    const citation = available.get(refKey(match.ref));
    if (start < match.start) {parts.push({ type: 'text', text: text.slice(start, match.start) });}
    parts.push(citation ? { type: 'cite', citation } : { type: 'text', text: '[Source unavailable]' });
    start = match.end;
  }
  if (start < text.length) {parts.push({ type: 'text', text: text.slice(start) });}
  return parts;
}

/** Agent diagnostics may include prompts, local paths and credentials. Only
 * the reason category and a fixed explanation can cross the IPC boundary. */
export function chatFailure(reason: unknown, startupWarning?: (reason: string) => void): KbFailure {
  const detail = typeof reason === 'string' ? reason.slice(0, 4096) : '';
  const base = { retry_at: null, code: null };
  if (/\b(?:429|rate limit|quota|usage limit|too many requests)\b/i.test(detail)) {
    return { ...base, kind:'limit', message:'The agent reached its usage limit.' };
  }
  if (/\b(?:401|unauthorized|auth(?:entication)? (?:failed|required)|not logged in|sign in|invalid api key)\b/i.test(detail)) {
    return { ...base, kind:'auth', message:'The agent needs you to sign in again.' };
  }
  if (startupWarning && /\b(?:command timed out after \d+ms|managed service port .*already in use|failed to launch ACP agent)\b/i.test(detail)) {
    const cause = /already in use/i.test(detail) ? 'port in use' : /timed out/i.test(detail) ? 'timeout' : 'launch';
    startupWarning('OpenCode startup failed (' + cause + ').');
    return { ...base, kind:'other', message:'OpenCode didn’t start. Try again.' };
  }
  if (/\b(?:network|offline|timed? ?out|econnreset|econnrefused|connection (?:lost|closed|failed)|disconnected)\b/i.test(detail)) {
    return { ...base, kind:'network', message:'The connection to the agent failed.' };
  }
  if (/\b(?:context (?:length|window)|maximum context|too many tokens)\b/i.test(detail)) {
    return { ...base, kind:'limit', message:'The message exceeds the agent’s context limit.' };
  }
  return { ...base, kind:'other', message:'The agent could not complete this turn.' };
}

function terminalStatus(value: unknown): KbMessage['state'] | undefined {
  switch (value) {
    case 'completed': return 'done';
    case 'failed': case 'error': return 'failed';
    case 'interrupted': return 'interrupted';
    case 'cancelled': return 'cancelled';
    default: return undefined;
  }
}

export function flattened(rows: Array<unknown>, cap: number, outcomes?: Map<string, KbMessage['state']>, threadId?: string): Array<RawTimelineRow> {
  const out = new Map<string, RawTimelineRow>();
  const explicitOutcomes = new Set(outcomes?.keys());
  function visit(children: Array<unknown>, depth: number) {
    if (depth > 6) { return; }
    for (const row of children) {
      if (!record(row) || typeof row.id !== 'string' || (threadId && row.threadId !== threadId)) { continue; }
      if (row.kind === 'turn' && Array.isArray(row.children)) {
        const state = terminalStatus(row.status);
        if (outcomes && typeof row.turnId === 'string' && state && !explicitOutcomes.has(row.turnId)) { outcomes.set(row.turnId, state); }
        visit(row.children, depth + 1);
      } else {
        out.set(row.id, row);
        if (out.size > cap) {
          const oldest = out.keys().next().value;
          if (oldest !== undefined) { out.delete(oldest); }
        }
      }
    }
  }
  visit(rows, 0);
  return [...out.values()];
}

function conversational(row: RawTimelineRow): boolean {
  return row.kind === 'work' || (row.kind === 'system' && row.operationKind === 'reasoning')
    || (row.kind === 'conversation' && (row.role === 'assistant' || (row.role === 'user' && row.initiator === 'user')));
}

/** Keep the original turn wrappers: their status, duration and model belong
 * to every slice of the turn, including a slice made entirely of work rows. */
export function selectedTimelineRows(rows: Array<unknown>, selected: ReadonlySet<RawTimelineRow>, depth = 0): Array<RawTimelineRow> {
  if (depth > 6) {return [];}
  return rows.flatMap(row => {
    if (!record(row)) {return [];}
    if (row.kind !== 'turn' || !Array.isArray(row.children)) {return selected.has(row) ? [row] : [];}
    const children = selectedTimelineRows(row.children, selected, depth + 1);
    return children.length ? [{...row, children}] : [];
  });
}

export function leadingAssistantTurn(rows: Array<unknown>, threadId?: string): string | undefined {
  const current = flattened(rows, 1500).find((row) => (!threadId || row.threadId === threadId) && conversational(row));
  return current && current.role !== 'user' && typeof current.turnId === 'string' ? current.turnId : undefined;
}

export function adjacentTurnRows(rows: Array<unknown>, threadId: string, turnId: string) {
  const all = flattened(rows, 1500).filter((row) => row.threadId === threadId);
  const group = all.filter((row) => row.turnId === turnId);
  const leading = all.find((row) => conversational(row));
  return { rows: group, hasUnconsumedRows: all.length !== group.length, reachesStart: !group.length || (leading !== undefined && leadingAssistantTurn(all, threadId) !== turnId) };
}

export interface TimelineMessageIdentity {
  id: string;
  nativeRowId: string;
  role: 'user' | 'assistant';
  sourceSeqStart: number;
  sourceSeqEnd: number;
  turnId?: string;
}

export function timelineMessageIdentities(rows: Array<unknown>, threadId: string): Array<TimelineMessageIdentity> {
  return flattened(rows, 1500).flatMap((row) => {
    const { id, role, text, sourceSeqStart, sourceSeqEnd, turnId } = row;
    if (row.threadId !== threadId || row.kind !== 'conversation' || typeof id !== 'string' || typeof text !== 'string' || !text.trim()
      || typeof sourceSeqStart !== 'number' || typeof sourceSeqEnd !== 'number'
      || !Number.isSafeInteger(sourceSeqStart) || !Number.isSafeInteger(sourceSeqEnd)
      || sourceSeqStart < 0 || sourceSeqEnd < sourceSeqStart) { return []; }
    if ((role === 'user' && row.initiator === 'user' && !isReservation(text))
      || (role === 'assistant' && !legacyManagerMessage(id))) {
      const nativeTurn = typeof turnId === 'string' ? turnId : undefined;
      return [{ id: role === 'assistant' && nativeTurn ? assistantMessageId(nativeTurn) : id,
        nativeRowId: id, role, sourceSeqStart, sourceSeqEnd, turnId: nativeTurn }];
    }
    return [];
  });
}

export function assistantTurnSequences(rows: Array<unknown>, threadId?: string): Map<string, number> {
  const turns = new Map<string, number>();
  for (const row of flattened(rows, 1500)) {
    const { id, turnId, sourceSeqStart } = row;
    if ((!threadId || row.threadId === threadId) && row.kind === 'conversation' && row.role === 'assistant' && typeof id === 'string'
      && !legacyManagerMessage(id) && typeof turnId === 'string' && typeof sourceSeqStart === 'number'
      && Number.isSafeInteger(sourceSeqStart) && sourceSeqStart >= 0) {
      turns.set(turnId, Math.max(turns.get(turnId) ?? 0, sourceSeqStart));
    }
  }
  return turns;
}

const labels = new Map([
  ['web-search', 'Searched the web outside SKAZ'], ['web-fetch', 'Read a web page outside SKAZ'],
  ['tool', 'Tool'], ['command', 'Ran a command'], ['file-change', 'Changed files'],
  ['file-read', 'Read a file'], ['search', 'Searched'], ['delegation', 'Agent activity'],
  ['image-generation', 'Generated an image'], ['plan-steps', 'Updated the plan'],
]);

const inProgress = new Map([
  ['web-search', 'Searching the web outside SKAZ'], ['web-fetch', 'Reading a web page outside SKAZ'],
  ['tool', 'Tool'], ['command', 'Running a command'], ['file-change', 'Changing files'],
  ['file-read', 'Reading a file'], ['search', 'Searching'], ['delegation', 'Agent activity'],
  ['image-generation', 'Generating an image'], ['plan-steps', 'Updating the plan'],
]);

function searchTerm(tool: string | undefined, args: unknown) {
  switch (tool) {
    case 'skaz_search':
    case 'skaz_web_search':
    case 'skaz_science_search': return plainText(fields(args)?.query, 1024);
    case 'skaz_grep': return plainText(fields(args)?.pattern, 300);
    default: return null;
  }
}

export function isPlanCall(row: RawTimelineRow): boolean {
  return row.kind === 'work' && row.workKind === 'tool' && typeof row.toolName === 'string'
    && normalizeSkazToolName(row.toolName) === 'skaz_plan';
}

function milliseconds(row: RawTimelineRow): number | undefined {
  const { startedAt, completedAt, durationMs } = row;
  const duration = durationMs ?? (typeof startedAt === 'number' && typeof completedAt === 'number'
    ? completedAt - startedAt : undefined);
  return typeof duration === 'number' && Number.isSafeInteger(duration) && duration >= 0 ? duration : undefined;
}

function work(row: RawTimelineRow, id: string): KbToolPart & { command?: string; note?: string; termination?: string } {
  const name = typeof row.workKind === 'string' && labels.has(row.workKind) ? row.workKind : 'bb';
  const state = typeof row.status === 'string' ? row.status.trim().toLowerCase() : '';
  const permission = typeof row.approvalStatus === 'string' ? row.approvalStatus.trim().toLowerCase() : '';
  const denied = ['deny','denied','rejected'].some(value => value === permission || value === state);
  // An adapter can retain the approval flag on the terminal tool event.
  const status = denied ? 'stopped' : state === 'completed' ? 'done' :
    state === 'failed' || state === 'error' ? 'error' :
    ['interrupted', 'cancelled', 'canceled', 'stopped'].includes(state) ? 'stopped' :
    state === 'running' || state === 'pending' || permission === 'waiting_for_approval' ? 'running' : 'unknown';
  const completed = status === 'done';
  const action = name === 'tool' ? libraryAction(row.toolName, !completed) : undefined;
  const duration = milliseconds(row);
  // BB provides queries separately from results and page contents.
  const note = name === 'web-search' && Array.isArray(row.queries)
    ? row.queries.slice(0, 12).map(query => plainText(query, 1024)).filter(Boolean).join(' · ')
    : searchTerm(action?.name, row.toolArgs);
  return { type: 'tool', name: action?.name ?? name, label: action?.label ?? (completed ? labels : inProgress).get(name) ?? 'Agent activity',
    ...(denied && {denied}),
    ...(!denied && status === 'stopped' && {termination:state === 'canceled' ? 'cancelled' : state}),
    ...(note && { note }),
    ...(duration !== undefined && { duration_ms: duration }),
    ...(typeof row.startedAt === 'number' && Number.isSafeInteger(row.startedAt) && Math.abs(row.startedAt) <= 8.64e15
      && { started_at: new Date(row.startedAt).toISOString() }),
    ...(name === 'command' && typeof row.command === 'string' && { command: row.command }),
    call_id: typeof row.callId === 'string' ? row.callId : id, status };
}

function message(row: RawTimelineRow, options: ProjectionOptions, liveTurnId: unknown, outcomes: ReadonlyMap<string, KbMessage['state']>, started: boolean): BbChatMessage | null {
  if (isPlanCall(row)) { return null; }
  const { id, sourceSeqStart, createdAt, kind, role } = row;
  const question = kind === 'conversation' && role === 'user' && typeof row.text === 'string' ? planQuestion(row.text) : undefined;
  const text = question?.text ?? row.text;
  if (options.threadId && row.threadId !== options.threadId) { return null; }
  if (typeof id !== 'string' || typeof sourceSeqStart !== 'number' || !Number.isSafeInteger(sourceSeqStart)
      || typeof createdAt !== 'number' || !Number.isFinite(createdAt) || Math.abs(createdAt) > 8.64e15) {return null;}
  const parts: Array<KbMessagePart> = [];
  let messageRole: KbMessage['role'];
  if (kind === 'conversation' && (role === 'assistant' || role === 'user') && typeof text === 'string') {
    // Provider echoes are user-shaped rows with a system initiator and can contain agent-only prompt text.
    if (role === 'user' && (row.initiator !== 'user' || isReservation(text))) { return null; }
    if (role === 'assistant' && (legacyManagerMessage(id) || (options.completedAnswerTurns
      && (typeof row.turnId !== 'string' || !options.completedAnswerTurns.has(row.turnId))))) { return null; }
    if (role === 'assistant' && !text.length) { return null; }
    const note = role === 'user' && !question?.note ? planChangeNote(text) : undefined;
    if (note) {
      messageRole = 'assistant';
      const change: KbToolPart & { note: string } = {
        type: 'tool', name: 'plan-change', label: 'You changed the plan', call_id: id, status: 'done', note,
      };
      parts.push(change);
    } else {
      messageRole = role;
      parts.push({ type: 'text', text });
    }
  } else if (kind === 'work' || (kind === 'system' && row.operationKind === 'reasoning')) {
    messageRole = 'assistant';
    parts.push(kind === 'work' ? work(row, id) : { type: 'tool', name: 'reasoning', label: 'Thought', call_id: id, status: 'unknown' });
  } else if (kind === 'system' && row.systemKind === 'operation' && row.operationKind === 'warning'
    && options.engine === 'hermes'
    && row.title === 'hermes acp could not restore the previous session; continuing in a fresh session without in-agent history.') {
    messageRole = 'system';
    parts.push({ type: 'text', text: 'Hermes reopened without the earlier chat context. Send your request again to continue.' });
  } else if (kind === 'system' && row.systemKind === 'error') {
    messageRole = 'system';
  } else {return null;}
  const finalState = typeof row.turnId === 'string' ? outcomes.get(row.turnId) : undefined;
  const streaming = !finalState && messageRole === 'assistant' && options.live && row.turnId === liveTurnId;
  const systemError = messageRole === 'system' && row.systemKind === 'error';
  const state = systemError ? 'failed' : messageRole === 'assistant' ? finalState ?? (streaming ? 'streaming' : 'done') : 'done';
  const known = typeof row.turnId === 'string' ? options.failures?.get(row.turnId) : undefined;
  const startup = systemError && options.engine === 'opencode' && !started;
  const failure = state === 'failed' ? known ?? chatFailure([row.title, row.detail].filter(s => typeof s === 'string').join(' '),
    startup ? reason => options.warn?.(reason) : undefined) : null;
  return { id, seq: sourceSeqStart, role: messageRole, ...(question?.note && {bbPlanNote: question.note}), created_at: new Date(createdAt).toISOString(), engine: options.engine,
    model: typeof row.model === 'string' && row.model.length <= 256 ? row.model : null, state, parts, failure, saved_page_id: null, input: messageRole === 'user' && typeof text === 'string'
      ? { text, mentions: [], quotes: [], attachments: [] } : null };
}

interface ProjectedRow { row: RawTimelineRow; message: KbMessage; inputSeq?: number }

// BB emits opaque SDK row keys, including punctuation that is invalid in the
// backend MessageId. Preserve the native key for selection, grouping and retry.
export function presentationId(id: string) {
  if (/^[a-zA-Z0-9_.:-]{1,200}$/u.test(id) && !id.startsWith('bb-key:')) { return id; }
  return 'bb-key:' + createHash('sha256').update(id).digest('hex');
}

async function presentCompleted(
  entries: Array<ProjectedRow>, project: NonNullable<ProjectionOptions['resolveAnswerParts']>,
  warn?: ProjectionOptions['warn'],
): Promise<void> {
  let batch: Array<BbAnswerInput> = [];
  let characters = 0;
  const byId = new Map<string, {message: KbMessage; tail: string}>();
  const apply = async () => {
    if (!batch.length) { return; }
    const asked = new Set(batch.map(({ id }) => id));
    let projected: ReadonlyArray<BbAnswerPresentation> = [];
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        projected = await project(batch);
        break;
      } catch {
        // The exception can contain the whole chat or a backend request URL.
        warn?.(attempt ? 'Answer projection failed twice. Showing original text.' : 'Answer projection failed. Retrying once.');
      }
    }
    for (const presentation of projected) {
      const target = asked.has(presentation.id) ? byId.get(presentation.id) : undefined;
      if (target) {
        const {message, tail} = target;
        // Linked saved answers are metadata. Preserve the native body if source projection is empty.
        if (presentation.parts.length) {
          message.parts = tail ? [...presentation.parts, {type:'text', text:tail}] : presentation.parts;
        }
        if (message.state === 'done') {message.saved_page_id = presentation.savedPageId;}
      }
    }
    batch = [];
    byId.clear();
    characters = 0;
  };
  for (const { row, message, inputSeq } of entries) {
    if (message.role !== 'assistant' || (message.state !== 'done' && message.state !== 'streaming')) { continue; }
    const part = message.parts[0];
    if (part?.type !== 'text' || !part.text.trim() || part.text.length > 200_000) { continue; }
    let text = part.text;
    if (message.state === 'streaming') {
      // Never submit an unfinished fence. Reuse the normal source checks for
      // paragraphs already followed by a blank line or another SDK row.
      if (!/⟦[wp]:|skaz-connection/iu.test(text)) {continue;}
      text = finishedProse(text, message !== entries.at(-1)?.message);
      if (!/⟦[wp]:|skaz-connection/iu.test(text)) {continue;}
    }
    if (batch.length >= 64 || characters + text.length > 1_000_000) { await apply(); }
    const id = presentationId(message.id);
    byId.set(id, {message, tail: part.text.slice(text.length)});
    const aliases = typeof row.turnId === 'string' ? [presentationId(assistantMessageId(row.turnId,inputSeq))] : undefined;
    batch.push({ id, text, aliases });
    characters += text.length;
  }
  await apply();
}

const wallTime = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= 8.64e15 ? v : undefined;
function toolWindow(row: RawTimelineRow, tool?: KbToolPart) {
  if (row.kind !== 'work' || !tool) {return;}
  // Provider duration can exclude minutes spent waiting for consent.
  // Keep wall time separate, never add the duration to infer an end.
  const startedAt = wallTime(row.startedAt) ?? wallTime(row.createdAt);
  const completedAt = tool.status === 'running' ? undefined : wallTime(row.completedAt);
  return {startedAt, ...(completedAt !== undefined && (startedAt === undefined || completedAt >= startedAt) && {completedAt})};
}

function grouped(entries: Array<ProjectedRow>, options: ProjectionOptions, boundaries: ReadonlySet<string>): Array<BbChatMessage> {
  const {beforePartialTurnId, inputBoundaries} = options;
  const groups = new Map<string, BbChatMessage>();
  const callPositions = new Map<string, number>();
  const calledAt = new Map<string, number>();
  const output: Array<BbChatMessage> = [];
  for (const { row, message, inputSeq } of entries) {
    if (message.role !== 'assistant' || typeof row.turnId !== 'string') {
      output.push(message);
      continue;
    }
    const id = assistantMessageId(row.turnId,inputSeq);
    let group = groups.get(id);
    if (!group) {
      group = { ...message, id, parts: [],
        bbAssistant: { turnId: row.turnId, ...(inputSeq !== undefined && {inputSeq}), fragments: [], beforePartial: beforePartialTurnId === row.turnId } };
      groups.set(id, group);
      output.push(group);
    }
    const tool = message.parts.length === 1 && message.parts[0]?.type === 'tool' ? message.parts[0] : undefined;
    const callId = tool?.call_id ?? undefined;
    const interval = toolWindow(row, tool);
    const key = callId ? JSON.stringify([id, callId]) : undefined;
    const existing = key === undefined ? undefined : callPositions.get(key);
    const index = group.bbAssistant?.fragments;
    const sourceSeqEnd = typeof row.sourceSeqEnd === 'number' && Number.isSafeInteger(row.sourceSeqEnd)
      ? Math.max(message.seq, row.sourceSeqEnd) : message.seq;
    const prior = existing === undefined ? undefined : index?.[existing];
    if (tool && prior) {
      if (sourceSeqEnd >= prior.sourceSeqEnd) {
        const start = key && calledAt.get(key);
        if (typeof start === 'number' && typeof row.createdAt === 'number' && row.createdAt >= start &&
            tool.status !== 'running' && tool.status !== 'unknown') {
          tool.duration_ms ??= row.createdAt - start;
          tool.started_at ??= new Date(start).toISOString();
          if (interval) {prior.completedAt = interval.completedAt ?? row.createdAt;}
        }
        group.parts[prior.partStart] = tool;
        prior.sourceSeqEnd = sourceSeqEnd;
      }
      continue;
    }
    const partStart = group.parts.length;
    for (const part of message.parts) { group.parts.push(part); }
    if (key && tool?.status === 'running' && typeof row.createdAt === 'number') {calledAt.set(key,row.createdAt);}
    if (key !== undefined && index) { callPositions.set(key, index.length); }
    const phase = row.kind === 'conversation' && (row.phase === 'commentary' || row.phase === 'final' || row.phase === 'final_answer')
      ? row.phase === 'commentary' ? 'commentary' : 'final' : undefined;
    const liveText = message.state === 'streaming' && typeof row.text === 'string' &&
      message.parts.some(p => p.type === 'page' || p.type === 'web_cite' || p.type === 'connection') ? row.text : undefined;
    index?.push({ id: message.id, callId, ...interval, ...(liveText && {liveText}), ...(phase && {phase}), sourceSeqStart: message.seq, sourceSeqEnd,
      partStart, partEnd: group.parts.length });
    group.saved_page_id = message.saved_page_id ?? group.saved_page_id;
  }
  for (const group of groups.values()) {
    // A successful native completion belongs only to the last accepted
    // input. Retain earlier partial text and canvases without making them
    // savable as a finished answer. Respect an explicit provider final.
    const meta = group.bbAssistant;
    const latest = meta && inputBoundaries?.get(meta.turnId)?.[0];
    const redirected = !!latest && latest.inputSeq !== meta?.inputSeq &&
      !meta?.fragments.some(f => f.phase === 'final');
    if (redirected) {
      group.state = 'interrupted';
      group.failure = null;
    }
    // Older providers supply no phase. A completed text separated from a later
    // answer by a tool belongs to the work log. Never guess from wording.
    // A partial page or a flat import without known turn boundaries cannot
    // prove that earlier prose was only a progress message.
    if (!group.bbAssistant || group.bbAssistant.beforePartial || !boundaries.has(group.bbAssistant.turnId)) {continue;}
    // During a live turn an observed action already separates the previous
    // update. Re-evaluate on completion so an answer without a final segment
    // stays readable and copyable even after a failed call.
    let laterAnswer = group.state === 'streaming' || redirected;
    let crossedCall = false;
    for (const fragment of [...(group.bbAssistant?.fragments ?? [])].reverse()) {
      if (fragment.callId) {
        const action = group.parts[fragment.partStart];
        if (laterAnswer && action?.type === 'tool' && action.name !== 'reasoning') { crossedCall = true; }
        continue;
      }
      if (fragment.phase === 'commentary') {continue;}
      if (!fragment.phase && crossedCall && group.parts.slice(fragment.partStart,fragment.partEnd)
          .every(part => part.type === 'text' && !part.text.includes('```'))) {fragment.phase = 'commentary';}
      else {laterAnswer = true;}
    }
    const fragments = group.bbAssistant?.fragments ?? [];
    if (fragments.some(f => f.phase === 'commentary')) {
      for (const f of fragments) {if (!f.callId && !f.phase) {f.phase = 'final';}}
    }
  }
  return output;
}

export async function projectChatRows(rows: Array<unknown>, options: ProjectionOptions): Promise<Array<BbChatMessage>> {
  const outcomes = new Map(options.turnOutcomes);
  const flattenedRows = flattened(rows, 1500, outcomes, options.threadId);
  const parents = new Map<string, RawTimelineRow>();
  for (const row of rows) {
    if (record(row) && row.kind === 'turn' && typeof row.turnId === 'string' &&
      (!options.threadId || row.threadId === options.threadId)) {parents.set(row.turnId, row);}
  }
  const finish = (entries: Array<ProjectedRow>) => {
    const results = grouped(entries, options, new Set([...parents.keys(), ...outcomes.keys()]));
    const bounds = new Map<string, {start?:number; end?:number}>();
    for (const {row, message} of entries) {
      if (typeof row.turnId !== 'string' || typeof row.createdAt !== 'number' || row.kind !== 'conversation') {continue;}
      const pair = bounds.get(row.turnId) ?? {};
      if (message.role === 'user') {pair.start ??= row.createdAt;}
      if (message.role === 'assistant' && message.state === 'done') {pair.end = row.createdAt;}
      bounds.set(row.turnId, pair);
    }
    for (const result of results) {
      const parent = result.bbAssistant && parents.get(result.bbAssistant.turnId);
      const pair = result.bbAssistant && bounds.get(result.bbAssistant.turnId);
      const duration = (parent && milliseconds(parent)) ?? (pair && milliseconds({startedAt:pair.start,completedAt:pair.end}));
      if (duration !== undefined) {result.work_duration_ms = duration;}
      if (typeof parent?.model === 'string' && parent.model.length <= 256) {result.model = parent.model;}
    }
    return results;
  };
  const liveTurnId = flattenedRows.filter((row) => typeof row.turnId === 'string' && conversational(row)).at(-1)?.turnId;
  const started = options.engine === 'opencode' ? new Set<string>() : undefined;
  const calls = new Map<string, number | undefined>();
  const entries = flattenedRows.flatMap((row) => {
    const turn = typeof row.turnId === 'string' ? row.turnId : '';
    const projected = message(row, options, liveTurnId, outcomes, started?.has(turn) ?? false);
    if (projected?.role === 'assistant' && turn) { started?.add(turn); }
    if (!projected) {return [];}
    const inputs = options.inputBoundaries?.get(turn);
    if (!inputs || projected.role !== 'assistant') {return [{row,message:projected}];}
    // Split only on a confirmed acceptance. A tool completing later remains
    // attached to the input that started it, even across another acceptance.
    let inputSeq = inputs.find(input => input.accepted <= projected.seq)?.inputSeq;
    const tool = projected.parts[0];
    if (tool?.type === 'tool' && tool.call_id) {
      const key = JSON.stringify([turn,tool.call_id]);
      if (calls.has(key)) {inputSeq = calls.get(key);}
      if (tool.status === 'running') {calls.set(key,inputSeq);}
      else {calls.delete(key);}
    }
    return [{row,message:projected,inputSeq}];
  });
  if (options.resolveAnswerParts) { await presentCompleted(entries, options.resolveAnswerParts, options.warn); }
  if (options.preserveSourceTokens) {return finish(entries);}
  const messages = entries.map((entry) => entry.message);
  const sourcesByPart = new Map<KbMessagePart, Array<CitationMatch>>();
  const unique = new Map<string, BbSourceRef>();
  for (const entry of messages) {
    if (entry.role !== 'assistant') {continue;}
    for (const part of entry.parts) {
      if (part.type !== 'text') {continue;}
      const matches = refs(part.text);
      for (const { ref } of matches) {
        unique.set(refKey(ref), ref);
      }
      if (matches.length) {sourcesByPart.set(part, matches);}
    }
  }
  if (unique.size === 0) { return finish(entries); }
  const requests = [...unique.values()];
  const found = new Map<string, KbCitation>();
  for (let offset = 0; offset < requests.length; offset += 100) {
    const batch = requests.slice(offset, offset + 100);
    try {
      const citations = await options.resolveSources(batch);
      for (const item of citations) {
        const ref = typeof item.lookup_index === 'number' ? batch[item.lookup_index] :
          batch.find(candidate => candidate.material_id === item.material_id && candidate.seg === item.seg && !candidate.quote);
        if (!ref || ref.material_id !== item.material_id || ref.seg !== item.seg) {continue;}
        if (ref.quote && !item.quote_status) {continue;}
        found.set(refKey(ref), item);
      }
    } catch {
      // Keep the answer and any successful batches. Never show an unchecked citation as verified.
      options.warn?.('Source verification failed for a batch.');
    }
  }
  for (const entry of messages) {
    entry.parts = entry.parts.flatMap((part) => part.type === 'text' && sourcesByPart.has(part)
      ? inlineSources(part.text, sourcesByPart.get(part) ?? [], found) : [part]);
  }
  return finish(entries);
}
