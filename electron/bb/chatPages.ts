import type { BbChatCursor } from '../../frontend/src/api/bbChat';
import type { KbFailure, KbMessage } from '../../frontend/src/api/kb/types.gen';
import type { BbChatSdk, ChatSdkTimeline } from './chatSdk';
import { adjacentTurnRows, assistantTurnSequences, chatFailure, leadingAssistantTurn } from './chatTimeline';
import { record } from './capabilityValues';

const MAX_ADJACENT_PAGES = 6;
type ThreadArea = BbChatSdk['threads'];

export function nativeTimeline(threads: Pick<ThreadArea, 'timeline'>, threadId: string, before?: BbChatCursor): Promise<ChatSdkTimeline> {
  return threads.timeline({ threadId, includeNestedRows: true, segmentLimit: 40,
    beforeAnchorSeq: before?.anchorSeq, beforeAnchorId: before?.anchorId });
}

export function earlierCursor(current: BbChatCursor, older: BbChatCursor | null, visited: Set<string>): older is BbChatCursor {
  if (!older || older.anchorSeq > current.anchorSeq || (older.anchorSeq === current.anchorSeq && older.anchorId === current.anchorId)) { return false; }
  return !visited.has(JSON.stringify(older));
}

/** Recover the beginning of the leading assistant turn without reading unrelated history. */
export async function readBbChatPage(threads: Pick<ThreadArea, 'timeline'>, threadId: string, before?: BbChatCursor) {
  const page = await nativeTimeline(threads, threadId, before);
  const turn = leadingAssistantTurn(page.rows, threadId);
  let cursor: BbChatCursor | null = page.timelinePage.olderCursor;
  if (!turn || !cursor || before) { return { ...page, beforePartialTurnId: cursor ? turn : undefined }; }
  const batches: Array<Array<unknown>> = [page.rows];
  const visited = new Set<string>();
  let resume: BbChatCursor | null = cursor;
  let mixedPage = false;
  for (let count = 0; count < MAX_ADJACENT_PAGES; count += 1) {
    visited.add(JSON.stringify(cursor));
    const previous: ChatSdkTimeline | null = await nativeTimeline(threads, threadId, cursor).catch(() => null);
    if (!previous) { break; }
    const adjacent = adjacentTurnRows(previous.rows, threadId, turn);
    batches.push(adjacent.rows);
    const older: BbChatCursor | null = previous.timelinePage.olderCursor;
    mixedPage ||= adjacent.hasUnconsumedRows;
    if (!mixedPage && (!older || earlierCursor(cursor, older, visited))) { resume = older; }
    if (adjacent.reachesStart || !older) {
      return { ...page, timelinePage: { olderCursor: resume }, rows: batches.reverse().flat(), beforePartialTurnId: undefined };
    }
    if (!earlierCursor(cursor, older, visited)) { break; }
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
