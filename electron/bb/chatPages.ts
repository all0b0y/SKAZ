import { createHash } from 'node:crypto';
import type { BbChatCursor } from '../../frontend/src/api/bbChat';
import { planChangeNote } from '../../frontend/src/api/bbPlan';
import type { KbFailure, KbMessage } from '../../frontend/src/api/kb/types.gen';
import type { BbChatSdk, ChatSdkTimeline } from './chatSdk';
import { adjacentTurnRows, assistantTurnSequences, chatFailure, flattened, leadingAssistantTurn, selectedTimelineRows } from './chatTimeline';
import { record } from './capabilityValues';

const MAX_ADJACENT_PAGES = 6;
const ROW_LIMIT = 1500;
type ThreadArea = BbChatSdk['threads'];

export function nativeTimeline(threads: Pick<ThreadArea, 'timeline'>, threadId: string, before?: BbChatCursor): Promise<ChatSdkTimeline> {
  return threads.timeline({ threadId, includeNestedRows: true, segmentLimit: 40,
    beforeAnchorSeq: before?.anchorSeq, beforeAnchorId: before?.anchorId });
}

export function earlierCursor(current: BbChatCursor, older: BbChatCursor | null, visited: Set<string>): older is BbChatCursor {
  if (!older || older.anchorSeq > current.anchorSeq || (older.anchorSeq === current.anchorSeq && older.anchorId === current.anchorId)) { return false; }
  return !visited.has(JSON.stringify(older));
}

// SDK cursors address whole segments. A single segment can contain more
// than a page of work. Its boundary must survive new rows at the tail.
const rowKey = (id: unknown) => createHash('sha256').update(String(id)).digest('hex');

async function boundedPage(threads: Pick<ThreadArea, 'timeline'>, threadId: string, before?: BbChatCursor) {
  const native = before?.native === undefined ? before : before.native ?? undefined;
  const page = await nativeTimeline(threads, threadId, native);
  const rows = flattened(page.rows, Number.MAX_SAFE_INTEGER, undefined, threadId);
  const end = before?.native === undefined ? rows.length : rows.findIndex(row =>
    row.sourceSeqStart === before.anchorSeq && rowKey(row.id) === before.anchorId);
  if (end < 0) {throw new Error('The chat history changed while reading this page.');}
  if (end === rows.length && end <= ROW_LIMIT) {return {...page, size: end, splitTurn:undefined};}

  let start = Math.max(0, end - ROW_LIMIT);
  const selected = new Set<typeof rows[number]>();
  const turn = rows[start]?.turnId;
  let splitTurn: string | undefined;
  const first = rows[start];
  if (start && typeof turn === 'string' &&
    (first?.role !== 'user' || (typeof first.text === 'string' && planChangeNote(first.text)))) {
    // Repeat the owning question on the split page. The usual merge by id
    // removes this overlap when the earlier steps arrive.
    for (let i = start - 1; i >= 0; i--) {
      const row = rows[i];
      if (!row || (row.turnId && row.turnId !== turn)) {break;}
      if (row.role === 'user' && row.initiator === 'user' && typeof row.text === 'string' && !planChangeNote(row.text)) {
        selected.add(row);
        splitTurn = turn;
        start++;
        break;
      }
    }
  }
  for (const row of rows.slice(start, end)) {selected.add(row);}
  const edge = rows[start];
  let olderCursor: BbChatCursor | null = page.timelinePage.olderCursor;
  if (start && edge) {
    if (typeof edge.sourceSeqStart !== 'number' || !Number.isSafeInteger(edge.sourceSeqStart)) {
      throw new Error('Invalid chat page boundary.');
    }
    olderCursor = {anchorSeq:edge.sourceSeqStart, anchorId:rowKey(edge.id),
      native:native ? {anchorSeq:native.anchorSeq, anchorId:native.anchorId} : null};
  }
  return {...page, rows:selectedTimelineRows(page.rows, selected), size:selected.size, splitTurn,
    timelinePage:{olderCursor}};
}

/** Recover the beginning of the leading assistant turn without reading unrelated history. */
export async function readBbChatPage(threads: Pick<ThreadArea, 'timeline'>, threadId: string, before?: BbChatCursor) {
  const { size, splitTurn, ...page } = await boundedPage(threads, threadId, before);
  const turn = splitTurn ?? leadingAssistantTurn(page.rows, threadId);
  let cursor: BbChatCursor | null = page.timelinePage.olderCursor;
  if (!turn || !cursor || before || cursor.native !== undefined) { return { ...page, beforePartialTurnId: cursor ? turn : undefined }; }
  const batches: Array<Array<unknown>> = [page.rows];
  let remaining = ROW_LIMIT - size;
  const visited = new Set<string>();
  let resume: BbChatCursor | null = cursor;
  let mixedPage = false;
  for (let count = 0; count < MAX_ADJACENT_PAGES; count += 1) {
    visited.add(JSON.stringify(cursor));
    const previous: ChatSdkTimeline | null = await boundedPage(threads, threadId, cursor).catch(() => null);
    if (!previous) { break; }
    const adjacent = adjacentTurnRows(previous.rows, threadId, turn);
    if (adjacent.rows.length > remaining) {break;}
    remaining -= adjacent.rows.length;
    batches.push(adjacent.rows);
    const older: BbChatCursor | null = previous.timelinePage.olderCursor;
    mixedPage ||= adjacent.hasUnconsumedRows;
    if (!mixedPage && (!older || earlierCursor(cursor, older, visited))) { resume = older; }
    if (adjacent.reachesStart || !older) {
      return { ...page, timelinePage: { olderCursor: resume }, rows: batches.reverse().flat(), beforePartialTurnId: undefined };
    }
    if (!earlierCursor(cursor, older, visited) || older.native !== undefined) { break; }
    cursor = older;
  }
  return { ...page, timelinePage: { olderCursor: resume }, rows: batches.reverse().flat(), beforePartialTurnId: turn };
}

function finalState(value: unknown): KbMessage['state'] | undefined {
  switch (value) {
    case 'completed': return 'done';
    case 'failed': return 'failed';
    case 'interrupted': return 'interrupted';
    case 'cancelled': return 'cancelled';
    default: return undefined;
  }
}

/** Only terminal events of the bound native turn may attest a final answer. */
export async function readTurnOutcomes(threads: Pick<ThreadArea, 'events'>, threadId: string, timeline: ChatSdkTimeline,
  failures?: Map<string, KbFailure>) {
  const pending = assistantTurnSequences(timeline.rows, threadId);
  const outcomes = new Map<string, KbMessage['state']>();
  if (!pending.size) { return outcomes; }
  const first = [...pending.values()].reduce((min, seq) => Math.min(min, seq), Number.POSITIVE_INFINITY);
  const afterSeq = Math.max(0, first - 1);
  let beforeSeq = timeline.maxSeq + 1;
  for (let page = 0; pending.size && page < 10; page += 1) {
    const events = await threads.events.list({ threadId, order: 'desc', limit: 100, types: ['turn/completed'], beforeSeq, afterSeq });
    for (const event of events) {
      const { data, scope, seq } = event;
      const turnId = scope?.kind === 'turn' ? scope.turnId : undefined;
      const anchor = turnId ? pending.get(turnId) : undefined;
      if (event.threadId !== threadId || event.type !== 'turn/completed' || !turnId || anchor === undefined
        || typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq > timeline.maxSeq || seq < anchor) { continue; }
      const state = data !== null && typeof data === 'object' && 'status' in data ? finalState(data.status) : undefined;
      if (state) { outcomes.set(turnId, state); }
      if (state === 'failed') {
        const reason = record(record(data)?.error)?.message;
        if (typeof reason === 'string') { failures?.set(turnId, chatFailure(reason)); }
      }
      pending.delete(turnId);
    }
    if (!pending.size || events.length < 100) { return outcomes; }
    const next = events.at(-1)?.seq;
    if (typeof next !== 'number' || !Number.isSafeInteger(next) || next >= beforeSeq || next <= afterSeq) {
      throw new Error('Could not verify bounded BB turn history.');
    }
    beforeSeq = next;
  }
  if (pending.size) { throw new Error('The BB turn history exceeds the verified page limit.'); }
  return outcomes;
}
