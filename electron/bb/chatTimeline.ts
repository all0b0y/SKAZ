import { createHash } from 'node:crypto';
import type { KbFailure } from '../../frontend/src/api/kb/types.gen';
import { planChangeNote } from '../../frontend/src/api/bbPlan';
import type { BbChatMessage } from '../../frontend/src/api/bbChat';
import type { KbCitation, KbMessage, KbMessagePart, KbToolPart } from '../../frontend/src/api/kb/types.gen';
import { codeModeAction, libraryAction, normalizeSkazToolName } from './materialActivity';
import { record as fields, text as plainText } from './capabilityValues';

export interface BbSourceRef { material_id: string; seg: number }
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
  completedAnswerTurns?: ReadonlySet<string>;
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
  turnId?: unknown;
}

function record(value: unknown): value is RawTimelineRow {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export const isReservation = (value: string) => /^\[SKAZ reserved request: [0-9a-f-]{36}\]$/iu.test(value);
// bb also represents an old system/manager/user_message as an assistant row.
const legacyManagerMessage = (id: string) => /:assistant:legacy:\d+$/u.test(id);
export const assistantMessageId = (turnId: string) => `bb-turn:${turnId}`;
const refKey = ({ material_id, seg }: BbSourceRef) => `${material_id}:seg-${seg}`;

interface CitationMatch {
  ref: BbSourceRef;
  start: number;
  end: number;
}

function refs(text: string): Array<CitationMatch> {
  const matches: Array<CitationMatch> = [];
  const pattern = /⟦m:(mat-[a-zA-Z0-9_-]{1,96}):([1-9]\d{0,7})(?:\|[^⟦⟧\r\n]{0,4000})?⟧|\b(mat-[a-zA-Z0-9_-]{1,96}):seg-([1-9]\d{0,7})\b/gu;
  for (const match of text.matchAll(pattern)) {
    const id = match[1] ?? match[3];
    if (id) {matches.push({ ref: { material_id: id, seg: Number(match[2] ?? match[4]) }, start: match.index, end: match.index + match[0].length });}
    if (matches.length === 48) {break;}
  }
  return matches;
}

function inlineSources(text: string, matches: Array<CitationMatch>, available: Map<string, KbCitation>): Array<KbMessagePart> {
  const parts: Array<KbMessagePart> = [];
  let start = 0;
  for (const match of matches) {
    const citation = available.get(refKey(match.ref));
    if (!citation) {continue;}
    if (start < match.start) {parts.push({ type: 'text', text: text.slice(start, match.start) });}
    parts.push({ type: 'cite', citation });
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

function work(row: RawTimelineRow, id: string): KbToolPart & { command?: string; note?: string } {
  const name = typeof row.workKind === 'string' && labels.has(row.workKind) ? row.workKind : 'bb';
  const normalized = typeof row.toolName === 'string' ? normalizeSkazToolName(row.toolName) : '';
  const action = name === 'tool'
    ? ((normalized === 'execute' || normalized === 'codemode'
      ? codeModeAction(row.toolArgs, row.status === 'running')
      : undefined) ?? libraryAction(row.toolName, row.status === 'running'))
    : undefined;
  // BB provides queries separately from results and page contents.
  const note = name === 'web-search' && Array.isArray(row.queries)
    ? row.queries.slice(0, 12).map(query => plainText(query, 1024)).filter(Boolean).join(' · ')
    : searchTerm(action?.name, row.toolArgs);
  const status = row.status === 'running' ? 'running' : (row.status === 'failed' || row.status === 'error') ? 'error'
    : row.status === 'interrupted' ? 'stopped' : row.status === 'completed' ? 'done' : 'unknown';
  return { type: 'tool', name: action?.name ?? name, label: action?.label ?? labels.get(name) ?? 'Agent activity',
    ...(note && { note }),
    ...(name === 'command' && typeof row.command === 'string' && { command: row.command }),
    call_id: typeof row.callId === 'string' ? row.callId : id, status };
}

function message(row: RawTimelineRow, options: ProjectionOptions, liveTurnId: unknown, outcomes: ReadonlyMap<string, KbMessage['state']>, started: boolean): KbMessage | null {
  if (isPlanCall(row)) { return null; }
  const { id, sourceSeqStart, createdAt, kind, role, text } = row;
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
    const note = role === 'user' ? planChangeNote(text) : undefined;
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
  return { id, seq: sourceSeqStart, role: messageRole, created_at: new Date(createdAt).toISOString(), engine: options.engine,
    model: options.model, state, parts, failure, saved_page_id: null, input: messageRole === 'user' && typeof text === 'string'
      ? { text, mentions: [], quotes: [], attachments: [] } : null };
}

interface ProjectedRow { row: RawTimelineRow; message: KbMessage }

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
  const byId = new Map<string, KbMessage>();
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
      const message = asked.has(presentation.id) ? byId.get(presentation.id) : undefined;
      if (message) {
        // Linked saved answers are metadata. Preserve the native body if source projection is empty.
        if (presentation.parts.length) { message.parts = presentation.parts; }
        message.saved_page_id = presentation.savedPageId;
      }
    }
    batch = [];
    byId.clear();
    characters = 0;
  };
  for (const { row, message } of entries) {
    if (message.role !== 'assistant' || message.state !== 'done') { continue; }
    const part = message.parts[0];
    if (part?.type !== 'text' || !part.text.trim() || part.text.length > 200_000) { continue; }
    if (batch.length >= 64 || characters + part.text.length > 1_000_000) { await apply(); }
    const id = presentationId(message.id);
    byId.set(id, message);
    const aliases = typeof row.turnId === 'string' ? [presentationId(assistantMessageId(row.turnId))] : undefined;
    batch.push({ id, text: part.text, aliases });
    characters += part.text.length;
  }
  await apply();
}

function grouped(entries: Array<ProjectedRow>, beforePartialTurnId?: string): Array<BbChatMessage> {
  const groups = new Map<string, BbChatMessage>();
  const callPositions = new Map<string, number>();
  const output: Array<BbChatMessage> = [];
  for (const { row, message } of entries) {
    if (message.role !== 'assistant' || typeof row.turnId !== 'string') {
      output.push(message);
      continue;
    }
    let group = groups.get(row.turnId);
    if (!group) {
      group = { ...message, id: assistantMessageId(row.turnId), parts: [],
        bbAssistant: { turnId: row.turnId, fragments: [], beforePartial: beforePartialTurnId === row.turnId } };
      groups.set(row.turnId, group);
      output.push(group);
    }
    const tool = message.parts.length === 1 && message.parts[0]?.type === 'tool' ? message.parts[0] : undefined;
    const callId = tool?.call_id ?? undefined;
    const key = callId ? JSON.stringify([row.turnId, callId]) : undefined;
    const existing = key === undefined ? undefined : callPositions.get(key);
    const index = group.bbAssistant?.fragments;
    const sourceSeqEnd = typeof row.sourceSeqEnd === 'number' && Number.isSafeInteger(row.sourceSeqEnd)
      ? Math.max(message.seq, row.sourceSeqEnd) : message.seq;
    const prior = existing === undefined ? undefined : index?.[existing];
    if (tool && prior) {
      if (sourceSeqEnd >= prior.sourceSeqEnd) {
        group.parts[prior.partStart] = tool;
        prior.sourceSeqEnd = sourceSeqEnd;
      }
      continue;
    }
    const partStart = group.parts.length;
    for (const part of message.parts) { group.parts.push(part); }
    if (key !== undefined && index) { callPositions.set(key, index.length); }
    index?.push({ id: message.id, callId, sourceSeqStart: message.seq, sourceSeqEnd,
      partStart, partEnd: group.parts.length });
    group.saved_page_id = message.saved_page_id ?? group.saved_page_id;
  }
  return output;
}

export async function projectChatRows(rows: Array<unknown>, options: ProjectionOptions): Promise<Array<BbChatMessage>> {
  const outcomes = new Map(options.turnOutcomes);
  const flattenedRows = flattened(rows, 1500, outcomes, options.threadId);
  const liveTurnId = flattenedRows.filter((row) => typeof row.turnId === 'string' && conversational(row)).at(-1)?.turnId;
  const started = options.engine === 'opencode' ? new Set<string>() : undefined;
  const entries = flattenedRows.flatMap((row) => {
    const turn = typeof row.turnId === 'string' ? row.turnId : '';
    const projected = message(row, options, liveTurnId, outcomes, started?.has(turn) ?? false);
    if (projected?.role === 'assistant' && turn) { started?.add(turn); }
    return projected ? [{ row, message: projected }] : [];
  });
  if (options.resolveAnswerParts) { await presentCompleted(entries, options.resolveAnswerParts, options.warn); }
  const messages = entries.map((entry) => entry.message);
  const sourcesByPart = new Map<KbMessagePart, Array<CitationMatch>>();
  const unique = new Map<string, BbSourceRef>();
  for (const entry of messages) {
    if (entry.role !== 'assistant') {continue;}
    for (const part of entry.parts) {
      if (part.type !== 'text') {continue;}
      const matches = refs(part.text);
      for (const { ref } of matches) {
        if (unique.size < 100) {unique.set(refKey(ref), ref);}
      }
      if (matches.length) {sourcesByPart.set(part, matches);}
    }
  }
  if (unique.size === 0) { return grouped(entries, options.beforePartialTurnId); }
  const citations = await options.resolveSources([...unique.values()]);
  const found = new Map(citations.filter((entry) => unique.has(refKey(entry))).map((entry) => [refKey(entry), entry]));
  for (const entry of messages) {
    entry.parts = entry.parts.flatMap((part) => part.type === 'text' && sourcesByPart.has(part)
      ? inlineSources(part.text, sourcesByPart.get(part) ?? [], found) : [part]);
  }
  return grouped(entries, options.beforePartialTurnId);
}
