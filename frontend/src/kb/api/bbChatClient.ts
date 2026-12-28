import type { BbChatAssistant, BbChatMessage, BbChatMessageFragment, BbChatRequest, BbChatResponse } from '../../api/bbChat';
import type { KbMessage, KbMessagePart } from '../../api/kb/types.gen';

export type BbChatInvoke = (request: BbChatRequest) => Promise<BbChatResponse>;

export class BbChatActionError extends Error {
  constructor(readonly code: string, message: string, readonly retainRequestId = false) {
    super(message);
  }
}

/** Adapt the trusted chat bridge for the existing chat store. */
export function createBbChatClient(invoke: BbChatInvoke) {
  return { async request(request: BbChatRequest) {
    const reply = await invoke(request);
    if (reply.kind === 'error') { throw new BbChatActionError(reply.code, reply.message, reply.retainRequestId); }
    return reply;
  } };
}

interface FragmentParts {
  source: BbChatMessageFragment;
  before: Array<KbMessagePart>;
  after: Array<KbMessagePart>;
  parts: Array<KbMessagePart>;
}

function fragment(value: unknown): value is BbChatMessageFragment {
  return value !== null && typeof value === 'object' && 'id' in value && typeof value.id === 'string'
    && (!('callId' in value) || value.callId === undefined || typeof value.callId === 'string')
    && 'sourceSeqStart' in value && Number.isSafeInteger(value.sourceSeqStart)
    && 'sourceSeqEnd' in value && Number.isSafeInteger(value.sourceSeqEnd)
    && 'partStart' in value && Number.isSafeInteger(value.partStart)
    && 'partEnd' in value && Number.isSafeInteger(value.partEnd);
}

export function assistantTurn(message: BbChatMessage): BbChatAssistant | undefined {
  const turn = message.bbAssistant;
  if (turn === null || typeof turn !== 'object' || !('turnId' in turn) || typeof turn.turnId !== 'string'
    || !('fragments' in turn) || !Array.isArray(turn.fragments) || !turn.fragments.every(fragment)) { return; }
  return { ...turn, beforePartial: turn.beforePartial === true };
}

function partsOf(message: KbMessage, turn: BbChatAssistant): Array<FragmentParts> {
  let cursor = 0;
  const rows: Array<FragmentParts> = [];
  for (const source of turn.fragments) {
    const { partStart, partEnd } = source;
    if (partStart < cursor || partEnd < partStart || partEnd > message.parts.length) { continue; }
    rows.push({ source, before: message.parts.slice(cursor, partStart), after: [], parts: message.parts.slice(partStart, partEnd) });
    cursor = partEnd;
  }
  const last = rows.at(-1);
  if (last) { last.after = message.parts.slice(cursor); }
  return rows;
}

function withParts(message: BbChatMessage, turn: BbChatAssistant, rows: Array<FragmentParts>): BbChatMessage {
  if (!rows.length) { return { ...message, bbAssistant: turn }; }
  const parts: Array<KbMessagePart> = [];
  const fragments = rows.map(({ source, parts: body, before, after }) => {
    for (const part of before) { parts.push(part); }
    const partStart = parts.length;
    for (const part of body) { parts.push(part); }
    const partEnd = parts.length;
    for (const part of after) { parts.push(part); }
    return { ...source, partStart, partEnd };
  });
  return { ...message, seq: fragments[0]?.sourceSeqStart ?? message.seq, parts, bbAssistant: { ...turn, fragments } };
}

function joinTurn(older: BbChatMessage, current: BbChatMessage): BbChatMessage {
  const oldTurn = assistantTurn(older);
  const nextTurn = assistantTurn(current);
  if (!oldTurn || !nextTurn || oldTurn.turnId !== nextTurn.turnId) { return current; }
  if (oldTurn.requestId && nextTurn.requestId && oldTurn.requestId !== nextTurn.requestId) {return current;}
  // Access checks and replacement answers cover the whole request. A raw
  // fragment from either overlapping page must not restore discarded prose.
  if (nextTurn.withheld) {return current;}
  if (oldTurn.withheld) {return older;}
  if (nextTurn.replaced || (current.state === 'interrupted' && !current.parts.length)) {return current;}
  if (oldTurn.replaced) {
    // A verified final can supersede a masked, still streaming placeholder.
    return older.state === 'streaming' && current.state === 'done' && nextTurn.bbLocalEvidence?.verified
      ? current : older;
  }
  const rows = new Map<string, FragmentParts>();
  function add(row: FragmentParts) {
    const key = row.source.callId ? `call:${row.source.callId}` : `row:${row.source.id}`;
    const prior = rows.get(key);
    if (row.source.callId && prior) {
      const earliest = prior.source.sourceSeqStart <= row.source.sourceSeqStart ? prior.source : row.source;
      rows.set(key, { ...row, source: { ...earliest, sourceSeqEnd: Math.max(prior.source.sourceSeqEnd, row.source.sourceSeqEnd) } });
    } else { rows.set(key, row); }
  }
  for (const row of partsOf(older, oldTurn)) { add(row); }
  for (const row of partsOf(current, nextTurn)) { add(row); }
  const ordered = [...rows.values()].sort((a, b) => a.source.sourceSeqStart - b.source.sourceSeqStart);
  return withParts({ ...current, bbReplyTo: current.bbReplyTo ?? older.bbReplyTo,
    work_duration_ms: current.work_duration_ms ?? older.work_duration_ms, created_at: older.created_at < current.created_at ? older.created_at : current.created_at,
    saved_page_id: current.saved_page_id ?? older.saved_page_id }, {
    ...nextTurn, requestId: nextTurn.requestId ?? oldTurn.requestId, plan: nextTurn.plan ?? oldTurn.plan, beforePartial: oldTurn.beforePartial === true && nextTurn.beforePartial === true,
  }, ordered);
}

/** Join adjacent native pages, retaining the latest version of each overlapping row. */
export function mergeBbChatMessages(older: ReadonlyArray<KbMessage>, current: ReadonlyArray<KbMessage>): Array<BbChatMessage> {
  const messages = new Map(older.map((message) => [message.id, message]));
  for (const message of current) {
    const earlier = messages.get(message.id);
    messages.set(message.id, earlier ? joinTurn(earlier, message) : message);
  }
  return [...messages.values()].sort((a, b) => a.seq - b.seq);
}

/** Rows and fragments that slid past the beginning of a newer snapshot. */
export function bbChatHistoryPrefix(previous: ReadonlyArray<KbMessage>, latest: ReadonlyArray<KbMessage>): Array<BbChatMessage> {
  if (!latest.length) { return [...previous]; }
  const currentById = new Map(latest.map((message) => [message.id, message]));
  const floor = latest.reduce((min, message) => Math.min(min, message.seq), Number.POSITIVE_INFINITY);
  return previous.flatMap((message) => {
    const current = currentById.get(message.id);
    if (!current) { return message.seq < floor ? [message] : []; }
    const oldTurn = assistantTurn(message);
    const nextTurn = assistantTurn(current);
    if (oldTurn?.withheld || oldTurn?.replaced) {return [message];}
    if (!oldTurn || !nextTurn?.beforePartial || oldTurn.turnId !== nextTurn.turnId) { return []; }
    const currentStart = nextTurn.fragments[0]?.sourceSeqStart ?? current.seq;
    const currentCalls = new Set(nextTurn.fragments.map(({ callId }) => callId));
    const earlier = partsOf(message, oldTurn).filter(({ source }) => source.sourceSeqEnd < currentStart
      || (source.callId !== undefined && currentCalls.has(source.callId) && source.sourceSeqStart < currentStart));
    return earlier.length ? [withParts(message, oldTurn, earlier)] : [];
  });
}

/** Keep previously loaded history while replacing the latest native snapshot window. */
export function refreshBbChatMessages(previous: ReadonlyArray<KbMessage>, latest: ReadonlyArray<KbMessage>): Array<BbChatMessage> {
  if (!latest.length) { return [...previous]; }
  return mergeBbChatMessages(bbChatHistoryPrefix(previous, latest), latest);
}
