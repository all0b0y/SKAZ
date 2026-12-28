import type { BbChatMessage } from '../../frontend/src/api/bbChat';
import { planChangeNote, planQuestion } from '../../frontend/src/api/bbPlan';
import type { KbFailure, KbMessage } from '../../frontend/src/api/kb/types.gen';
import { shareableMessageText } from './chatContinuation';
import { count, record, text } from './capabilityValues';
import type { BbChatBinding, BbChatBindings } from './chatBindings';
import type { BbChatSdk, ChatSdkPrompt, ChatSdkTimeline } from './chatSdk';
import { assistantMessageId, chatFailure, flattened, timelineMessageIdentities } from './chatTimeline';
import { aggregateLinks, filterEvidence, suppress } from './chatEvidence';
import { localEvidence } from './materialActivity';

interface Question {
  planEdit?: boolean;
  /** The user or SKAZ asked the agent to compact its context. Not a message. */
  compaction?: boolean;
  receipt?: string;
  evidence?: string;
  local?: ReturnType<typeof localEvidence>;
  seq: number;
  accepted?: number;
  acceptedAt?: number;
  createdAt?: number;
  model?: string;
  turn?: Turn;
  stopped?: boolean;
}
interface Turn {
  id: string;
  question?: Question;
  inputs?: Array<Question>;
  started?: number;
  ended?: number;
  terminal?: KbMessage['state'];
  error?: string;
}
const prefix = 'SKAZ transport receipt ';
const sectionPrefix = 'skaz-dispatch:';
const sectionLabel = 'SKAZ context';

// BB persists section references on queue rows and native requested events.
// The provider adapters consume text, while the dispatch hook sees metadata.
// Do not use a plugin/command mention here: BB expands those into extra input.
export function receiptReference(requestId: string): ChatSdkPrompt {
  return {type:'text', visibility:'agent-only', text:sectionLabel, mentions:[{
    start:0, end:sectionLabel.length, resource:{kind:'section', sectionId:sectionPrefix+requestId, label:sectionLabel},
  }]};
}

export function readEvidence(input: unknown): string | undefined {
  if (!Array.isArray(input)) {return;}
  const notes = input.flatMap(part => {
    const entry = record(part);
    return entry?.type === 'text' && entry.visibility === 'agent-only' && typeof entry.text === 'string'
      && entry.text.startsWith('SKAZ local evidence v1 ') && entry.text.length <= 128_000 ? [entry.text] : [];
  });
  return notes.length === 1 ? notes[0] : undefined;
}

export function readReceipt(input: unknown): string | undefined {
  if (!Array.isArray(input)) { return; }
  let found: string | undefined;
  for (const raw of input) {
    const entry = record(raw);
    if (entry?.type !== 'text' || entry.visibility !== 'agent-only') { continue; }
    const value = text(entry.text, 256);
    let id: string | undefined;
    if (value?.startsWith(prefix)) {
      id = value.slice(prefix.length); // pre-migration events
    } else if (value === sectionLabel) {
      const mention = Array.isArray(entry.mentions) && entry.mentions.length === 1 ? record(entry.mentions[0]) : null;
      const ref = record(mention?.resource);
      const key = text(ref?.sectionId, 256);
      if (mention?.start !== 0 || mention.end !== sectionLabel.length || ref?.kind !== 'section'
        || ref.label !== sectionLabel || !key?.startsWith(sectionPrefix)) {return;}
      id = key.slice(sectionPrefix.length);
    } else {continue;}
    if (found || !/^[a-zA-Z0-9_.:@-]{1,192}$/u.test(id)) {return;}
    found = id;
  }
  return found;
}

/** Hermes has no compaction request in its protocol, only a command. Any text after it would steer the summary. */
export const HERMES_COMPACT = '/compress';
/** A compaction request: the engine's own command or Hermes's, never a user's message, which carries a receipt. */
export function isCompaction(input: unknown): boolean {
  if (!Array.isArray(input) || input.length !== 1 || readReceipt(input)) {return false;}
  const said = record(input[0]);
  return said?.type === 'text' && (said.text === '/compact' || said.text === HERMES_COMPACT);
}

type Lifecycle = Awaited<ReturnType<BbChatSdk['threads']['events']['list']>>;

function planInput(input: unknown) {
  if (!Array.isArray(input)) {return false;}
  const visible = input.map(record).filter(part => part?.type === 'text' && part.visibility !== 'agent-only');
  const body = visible[0]?.text;
  return visible.length === 1 && typeof body === 'string' && !!planChangeNote(body);
}

// The SDK paginates rows independently from event sequences. Thousands of
// token deltas may separate the first visible row from its original request.
function needsPriorEvents(events:Lifecycle, threadId:string, turns:Set<string>, first:number) {
  const starts = new Set(turns);
  const requested = new Set<string>();
  const accepted = new Set<string>();
  for (const event of events) {
    const data = record(event.data);
    if (event.threadId !== threadId || event.parentToolCallId || data?.parentToolCallId) {continue;}
    const id = event.scope?.kind === 'turn' ? event.scope.turnId : undefined;
    if (event.type === 'client/turn/requested') {
      const key = text(data?.requestId);
      if (key) {requested.add(key);}
    } else if (id && (turns.has(id) || event.seq===first)) {
      if (event.type === 'turn/started') {starts.delete(id);}
      if (event.type === 'turn/input/accepted' || event.type === 'turn/started') {
        const key = text(data?.clientRequestId) ?? text(data?.requestId);
        if (key) {accepted.add(key);}
      }
    }
  }
  return starts.size > 0 || [...accepted].some(key=>!requested.has(key));
}

/** The native request, accepted turn and SKAZ dispatch have different IDs.
 * Join by exact identity. A late answer must not adopt the next question. */
export async function readChatReceipts(threads: BbChatSdk['threads'], threadId: string, timeline: ChatSdkTimeline,
  failures: Map<string, KbFailure>, olderPage = false) {
  const questions = new Map<number, Question>();
  const accepted = new Map<number, Question>();
  const byId = new Map<string, Question>();
  const turns = new Map<string, Turn>();
  const outcomes = new Map<string, KbMessage['state']>();
  const ids = timelineMessageIdentities(timeline.rows, threadId);
  const first = ids.reduce((min, row) => Math.min(min, row.sourceSeqStart), timeline.maxSeq);
  const last = ids.reduce((max, row) => Math.max(max, row.sourceSeqEnd), 0);
  const visibleTurns = new Set(ids.flatMap(row=>row.role==='assistant'&&row.turnId?[row.turnId]:[]));
  const floor = Math.max(0, first - 100);
  let afterSeq = floor;
  let beforeSeq = olderPage && last ? Math.min(last + 101, timeline.maxSeq + 1) : timeline.maxSeq + 1;
  const events: Lifecycle = [];
  for (let i = 0; i < 12 && beforeSeq > 1; i++) {
    const backfill = afterSeq < floor;
    const limit = backfill ? 20 : 100;
    const page = await threads.events.list({ threadId, order: 'desc', limit, afterSeq, beforeSeq, types: [
      'client/turn/requested', 'turn/input/accepted', 'turn/started', 'turn/completed', 'system/thread/interrupted',
    ] });
    events.push(...page);
    const edge = page.at(-1)?.seq;
    if (backfill && !needsPriorEvents(events,threadId,visibleTurns,first)) {break;}
    if (page.length < limit || !edge || edge >= beforeSeq || edge <= afterSeq) {
      if (afterSeq && needsPriorEvents(events,threadId,visibleTurns,first)) {
        beforeSeq = afterSeq+1;
        afterSeq = 0;
        continue;
      }
      break;
    }
    beforeSeq = edge;
    if (i===11) {throw new Error('Incomplete chat event history');}
  }
  // Some SDK versions keep the visible request only on the timeline, indexed
  // by either the request or its acceptance. Never infer edits from agent text.
  const edits = new Set(flattened(timeline.rows, 1500, undefined, threadId).flatMap(row =>
    row.kind === 'conversation' && row.role === 'user' && row.initiator === 'user' && typeof row.text === 'string'
      && planChangeNote(row.text) && typeof row.sourceSeqStart === 'number' ? [row.sourceSeqStart] : []));
  let current: Question | undefined;
  for (const event of events.sort((a,b) => (a.seq ?? 0) - (b.seq ?? 0))) {
    const seq = count(event.seq);
    const data = record(event.data);
    if (event.threadId !== threadId || event.parentToolCallId || data?.parentToolCallId || seq === null || seq > timeline.maxSeq) { continue; }
    const stamp = count(event.createdAt) ?? undefined;
    if (event.type === 'client/turn/requested') {
      const nativeId = text(data?.requestId);
      current = { receipt: readReceipt(data?.input), evidence:readEvidence(data?.input), local:localEvidence(data?.input),
        planEdit: edits.has(seq) || planInput(data?.input),
        compaction: isCompaction(data?.input), seq, createdAt: stamp, model: text(record(data?.execution)?.model, 200) ?? undefined };
      questions.set(seq, current);
      if (nativeId) { byId.set(nativeId, current); }
      continue;
    }
    if (event.type === 'system/thread/interrupted' && data?.reason === 'manual-stop' && current) {
      const turn = current.turn;
      if (turn?.terminal !== 'done' && turn?.terminal !== 'failed') {
        current.stopped = true;
        if (turn) {
          turn.ended ??= stamp;
          turn.terminal = 'interrupted';
          outcomes.set(turn.id, 'interrupted');
        }
      }
      continue;
    }
    const id = event.scope?.kind === 'turn' ? event.scope.turnId : undefined;
    if (!id) { continue; }
    const turn: Turn = turns.get(id) ?? { id };
    turns.set(id, turn);
    if (event.type === 'turn/input/accepted') {
      const question = byId.get(text(data?.clientRequestId) ?? '');
      if (question && question.accepted === undefined) {
        question.turn = turn;
        question.accepted = seq;
        question.acceptedAt = stamp;
        question.planEdit ||= edits.has(seq);
        accepted.set(seq, question);
        if (!turn.question || (turn.question.planEdit && !question.planEdit)) {turn.question = question;}
      }
    } else if (event.type === 'turn/started') {
      turn.started = stamp;
      const nativeId = text(data?.clientRequestId) ?? text(data?.requestId);
      const question = nativeId ? byId.get(nativeId) : undefined;
      if (question) {
        question.turn = turn;
        if (!question.planEdit || !turn.question) {turn.question = question;}
      }
    } else if (event.type === 'turn/completed') {
      turn.ended ??= stamp;
      const state = data?.status;
      if (state === 'completed' || state === 'failed' || state === 'interrupted' || state === 'cancelled') {
        if (turn.terminal !== 'interrupted' && turn.terminal !== 'cancelled') {
          turn.terminal = state === 'completed' ? 'done' : state;
          outcomes.set(id, turn.terminal);
          if (state === 'failed') {
            const reason = record(data?.error)?.message;
            // OpenCode can end a turn without a reason: the error row of the timeline names it then.
            if (typeof reason === 'string') { failures.set(id, chatFailure(reason)); turn.error = reason; }
          }
        }
      }
    }
  }
  // Resolve the original input before placing boundaries. BB may record
  // a steer before the turn's start. A plan edit has no /compose input.
  for (const question of accepted.values()) {
    const turn = question.turn;
    if (turn && !question.planEdit && question !== turn.question) {(turn.inputs ??= []).push(question);}
  }
  for (const question of questions.values()) {
    if (question.stopped && question.turn?.question === question) {
      question.turn.terminal = 'interrupted';
      outcomes.set(question.turn.id, 'interrupted');
    }
  }
  const boundaries = new Map<string, Array<{accepted: number; inputSeq: number}>>();
  for (const [id, turn] of turns) {
    if (turn.inputs) {
      // Newest first so consumers can select the last input at any sequence.
      boundaries.set(id, turn.inputs.map(q => ({accepted:q.accepted ?? q.seq,inputSeq:q.seq})).reverse());
    }
  }
  return { questions, accepted, turns, outcomes, boundaries };
}

export type ChatReceipts = Awaited<ReturnType<typeof readChatReceipts>>;

export class ReceiptReadError extends Error {}

function refused(error: unknown) {
  const code = record(error)?.code;
  return record(error)?.status === 403 || code === 'BB_SCOPE_CHANGED' || code === 'BB_SOURCES_CHANGED'
    || code === 'BB_RECEIPT_CANCELLED' || code === 'BB_RECEIPT_ALREADY_USED';
}

export async function applyChatReceipts(page: ChatReceipts | undefined, messages: Array<BbChatMessage>, binding: BbChatBinding,
  api: BbChatBindings, current: () => void, notifyCompleted: boolean, raw = false) {
  const requested = new Set<string>();
  const evidence = new Map<string,string>();
  const originalQuestions = new Map<string,string>();
  const withheld = new Set<string>();
  const unreadable = new Set<string>();
  let retry = !page && !!api.inputs;
  const changed = new Set<string>();
  const studyByTurn = new Map<string, Array<string>>();
  const prompts = new Map<Question, BbChatMessage>();
  const replies = new Map<Question, BbChatMessage>();
  for (const message of messages) {
    if (message.role === 'user') {
      // A steered user row can use the acceptance event rather than its
      // request. Both refer to the same receipt through clientRequestId.
      const question = page?.questions.get(message.seq) ?? page?.accepted.get(message.seq);
      if (!question) { continue; }
      prompts.set(question, message);
      if (question.turn?.inputs?.includes(question)) { message.bbInputSeq = question.seq; }
      if (question.model) { message.model = question.model; }
      if (question.receipt) { message.bbRequestId = question.receipt; requested.add(question.receipt); }
    }
    if (message.bbAssistant) {
      if (api.inputs && !page) {suppress(message, false);continue;}
      const { turnId, inputSeq } = message.bbAssistant;
      const turn = page?.turns.get(turnId);
      if (!turn) { continue; }
      const question = inputSeq === undefined ? turn.question : page?.questions.get(inputSeq);
      if (question && question.turn === turn) {replies.set(question, message);}
      const next = turn.inputs?.[(question ? turn.inputs.indexOf(question) : -1) + 1];
      const start = inputSeq === undefined ? turn.started : question?.acceptedAt;
      const end = next ? next.acceptedAt : turn.ended;
      if (question?.receipt) {
        message.bbAssistant.requestId = question.receipt;
        requested.add(question.receipt);
        if (question.evidence) {evidence.set(question.receipt,question.evidence);}
        if (question.local) {message.bbAssistant.bbLocalEvidence = question.local;}
        if (question.evidence && (question.stopped || turn.terminal === 'interrupted' ||
          turn.terminal === 'cancelled' || turn.terminal === 'failed')) {withheld.add(question.receipt);}
      }
      if (start !== undefined) { message.bbAssistant.startedAt = start; }
      if (question?.model) { message.model = question.model; }
      if (turn.inputs) {delete message.work_duration_ms;}
      if (start !== undefined && end !== undefined && end >= start) {
        message.work_duration_ms = end - start;
        if (turn.terminal === 'done' && message.state === 'done') {message.bbAssistant.completedAt = end;}
      }
    }
  }
  // A survey can span several authorization batches. Read receipt revisions
  // last so a scope change during one of those reads invalidates the result.
  const links=evidence.size ? await aggregateLinks(evidence,binding,api,current) : undefined;
  if (requested.size && api.inputs) {
    const ids = [...requested];
    for (let off = 0; off < ids.length; off += 50) {
      current();
      const batch = ids.slice(off, off + 50);
      const found = await api.inputs(binding, batch).catch((error: unknown) => {
        if (refused(error)) {for (const id of batch) {withheld.add(id);}}
        return null;
      });
      for (const id of found?.withheld ?? []) {withheld.add(id);}
      for (const id of batch) {if (!found?.inputs?.[id]) {unreadable.add(id);}}
      if (!found?.inputs && batch.some(id => !withheld.has(id))) {retry = true;}
      for (const id of found?.changed ?? []) {changed.add(id);}
      current();
      for (const [question, message] of prompts) {
        if (!question.receipt || !batch.includes(question.receipt)) { continue; }
        const id = question.receipt;
        const input = found?.inputs?.[id];
        if (question.turn && found?.study_ids && Object.hasOwn(found.study_ids, id)) {
          const key = question.turn.inputs ? replies.get(question)?.id : question.turn.id;
          if (key) {studyByTurn.set(key, found.study_ids[id] ?? []);}
        }
        if (input && typeof input.text === 'string') {
          if (evidence.has(id)) {originalQuestions.set(id,input.text);}
          const display = planQuestion(input.text);
          message.input = { ...input, text: display.text };
          if (display.note) {message.bbPlanNote = display.note;}
          else {delete message.bbPlanNote;}
          message.parts = display.text ? [{ type: 'text', text: display.text }] : [];
          const files = found?.files?.[id]?.filter(file => input.attachments.includes(file.id));
          if (files?.length) { message.bbFiles = files; }
        } else {
          const synthetic = message.parts.some(part => part.type === 'text' && part.text === 'Review the attached material.');
          message.bbInputUnavailable = true;
          message.input = null;
          if (synthetic || question.evidence) { message.parts = []; }
        }
      }
    }
  }
  // If the event ledger itself is unavailable there is no trustworthy
  // transport ID. Do not present the SDK fallback instruction as user input.
  for (const message of messages) {
    if (message.role !== 'user' || message.bbRequestId) { continue; }
    const synthetic = message.input?.text === 'Review the attached material.';
    if (synthetic || (api.inputs && !page)) {
      message.bbInputUnavailable = true;
      message.input = null;
      if (synthetic) { message.parts = []; }
    }
  }

  for (const message of messages) {
    const requestId = message.bbAssistant?.requestId;
    if (requestId && (withheld.has(requestId) || unreadable.has(requestId) || changed.has(requestId))) {
      if (message.bbAssistant) {delete message.bbAssistant.bbLocalEvidence;}
      if (withheld.has(requestId) || unreadable.has(requestId)) {
        evidence.delete(requestId);
        suppress(message, withheld.has(requestId));
      }
    }
  }
  if (links) {
    current();
    // Keep changed receipts tagged through filtering. Dropping the tag first
    // would let the provider's original, unverified text escape instead.
    filterEvidence(messages,evidence,links,changed,originalQuestions);
  }
  const latestPrompt = [...prompts.values()].at(-1);
  for (const [question, prompt] of prompts) {
    const turn = question.turn;
    const reply = replies.get(question);
    if (reply) { reply.bbReplyTo = prompt.id; }
    if (reply && messages.indexOf(reply) < messages.indexOf(prompt)) {
      // The engine may project the delayed queue row after its answer.
      prompt.seq = Math.max(0, reply.seq - 1);
      messages.splice(messages.indexOf(prompt), 1);
      messages.splice(messages.indexOf(reply), 0, prompt);
    }
    const lastInput = !turn?.inputs || turn.inputs.at(-1) === question;
    if (!raw && !reply && lastInput && (question.stopped || turn?.terminal === 'interrupted' || turn?.terminal === 'cancelled')) {
      const turnId = turn?.id ?? 'stopped-' + question.seq;
      const inputSeq = turn?.inputs && question.seq;
      messages.splice(messages.indexOf(prompt) + 1, 0, {
        id: assistantMessageId(turnId,inputSeq), seq: prompt.seq + 1, role: 'assistant', state: 'interrupted',
        created_at: prompt.created_at, engine: prompt.engine, model: prompt.model,
        parts: [], failure: null, saved_page_id: null, input: null, bbReplyTo: prompt.id,
        bbAssistant: { turnId, inputSeq, requestId: question.receipt, fragments: [] },
      });
    }
    if (notifyCompleted && prompt === latestPrompt && reply && turn?.terminal === 'done' && reply.state === 'done' && question.receipt && api.completed) {
      const content = shareableMessageText(reply);
      if (content.trim()) {
        current();
        try {
          await api.completed(binding, question.receipt, reply.id, content);
        } catch (error) {
          // A source may have been revoked after the snapshot was read. Never publish that final.
          const denied = refused(error);
          suppress(reply, denied);
          if (!denied) {retry = true;}
        }
        current();
      }
    }
  }
  if (retry) {throw new ReceiptReadError('Could not verify chat access. Try again.');}
  return studyByTurn;
}
