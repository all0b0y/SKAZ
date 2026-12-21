import type { BbChatMessage } from '../../frontend/src/api/bbChat';
import type { KbFailure, KbMessage } from '../../frontend/src/api/kb/types.gen';
import { shareableMessageText } from './chatContinuation';
import { count, record, text } from './capabilityValues';
import type { BbChatBinding, BbChatBindings } from './chatBindings';
import type { BbChatSdk, ChatSdkTimeline } from './chatSdk';
import { assistantMessageId, chatFailure, timelineMessageIdentities } from './chatTimeline';

interface Question {
  receipt?: string;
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
}
const prefix = 'SKAZ transport receipt ';
export function readReceipt(input: unknown): string | undefined {
  if (!Array.isArray(input)) { return; }
  for (const raw of input) {
    const entry = record(raw);
    const value = text(entry?.text, 256);
    if (entry?.type === 'text' && entry.visibility === 'agent-only' && value?.startsWith(prefix)) {
      const id = value.slice(prefix.length);
      if (/^[a-zA-Z0-9_.:@-]{1,192}$/u.test(id)) { return id; }
    }
  }
}

/** The native request, accepted turn and SKAZ dispatch have different IDs.
 * Join them within this page only. A late answer must not adopt the next question. */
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
  const afterSeq = Math.max(0, first - 100);
  let beforeSeq = olderPage && last ? Math.min(last + 101, timeline.maxSeq + 1) : timeline.maxSeq + 1;
  const events: Awaited<ReturnType<typeof threads.events.list>> = [];
  for (let i = 0; i < 12 && beforeSeq > 1; i++) {
    const page = await threads.events.list({ threadId, order: 'desc', limit: 100, afterSeq, beforeSeq, types: [
      'client/turn/requested', 'turn/input/accepted', 'turn/started', 'turn/completed', 'system/thread/interrupted',
    ] });
    events.push(...page);
    const edge = page.at(-1)?.seq;
    if (page.length < 100 || !edge || edge >= beforeSeq || edge <= afterSeq) { break; }
    beforeSeq = edge;
  }
  let current: Question | undefined;
  for (const event of events.sort((a,b) => (a.seq ?? 0) - (b.seq ?? 0))) {
    const seq = count(event.seq);
    const data = record(event.data);
    if (event.threadId !== threadId || event.parentToolCallId || data?.parentToolCallId || seq === null || seq > timeline.maxSeq) { continue; }
    const stamp = count(event.createdAt) ?? undefined;
    if (event.type === 'client/turn/requested') {
      const nativeId = text(data?.requestId);
      current = { receipt: readReceipt(data?.input), seq, createdAt: stamp, model: text(record(data?.execution)?.model, 192) ?? undefined };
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
        accepted.set(seq, question);
        turn.question ??= question;
        if (turn.question !== question) {(turn.inputs ??= []).push(question);}
      }
    } else if (event.type === 'turn/started') {
      turn.started = stamp;
      const nativeId = text(data?.clientRequestId) ?? text(data?.requestId);
      const question = nativeId ? byId.get(nativeId) : undefined;
      if (question) { question.turn = turn; turn.question = question; }
    } else if (event.type === 'turn/completed') {
      turn.ended ??= stamp;
      const state = data?.status;
      if (state === 'completed' || state === 'failed' || state === 'interrupted' || state === 'cancelled') {
        if (turn.terminal !== 'interrupted' && turn.terminal !== 'cancelled') {
          turn.terminal = state === 'completed' ? 'done' : state;
          outcomes.set(id, turn.terminal);
          if (state === 'failed') { failures.set(id, chatFailure(record(data?.error)?.message)); }
        }
      }
    }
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

type Page = Awaited<ReturnType<typeof readChatReceipts>>;

export async function applyChatReceipts(page: Page | undefined, messages: Array<BbChatMessage>, binding: BbChatBinding,
  api: BbChatBindings, current: () => void, notifyCompleted: boolean, raw = false) {
  const requested = new Set<string>();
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
      const { turnId, inputSeq } = message.bbAssistant;
      const turn = page?.turns.get(turnId);
      if (!turn) { continue; }
      const question = inputSeq === undefined ? turn.question : page?.questions.get(inputSeq);
      if (question && question.turn === turn) {replies.set(question, message);}
      const next = turn.inputs?.[(question ? turn.inputs.indexOf(question) : -1) + 1];
      const start = inputSeq === undefined ? turn.started : question?.acceptedAt;
      const end = next ? next.acceptedAt : turn.ended;
      if (question?.receipt) { message.bbAssistant.requestId = question.receipt; }
      if (start !== undefined) { message.bbAssistant.startedAt = start; }
      if (question?.model) { message.model = question.model; }
      if (turn.inputs) {delete message.work_duration_ms;}
      if (start !== undefined && end !== undefined && end >= start) {
        message.work_duration_ms = end - start;
        if (turn.terminal === 'done' && message.state === 'done') {message.bbAssistant.completedAt = end;}
      }
    }
  }
  if (requested.size && api.inputs) {
    const ids = [...requested];
    for (let off = 0; off < ids.length; off += 50) {
      current();
      const batch = ids.slice(off, off + 50);
      const found = await api.inputs(binding, batch).catch(() => null);
      current();
      for (const [question, message] of prompts) {
        if (!question.receipt || !batch.includes(question.receipt)) { continue; }
        const id = question.receipt;
        const input = found?.inputs[id];
        if (question.turn && found?.study_ids && Object.hasOwn(found.study_ids, id)) {
          const key = question.turn.inputs ? replies.get(question)?.id : question.turn.id;
          if (key) {studyByTurn.set(key, found.study_ids[id] ?? []);}
        }
        if (input && typeof input.text === 'string') {
          message.input = input;
          message.parts = input.text ? [{ type: 'text', text: input.text }] : [];
          const files = found?.files?.[id]?.filter(file => input.attachments.includes(file.id));
          if (files?.length) { message.bbFiles = files; }
        } else {
          const synthetic = message.parts.some(part => part.type === 'text' && part.text === 'Review the attached material.');
          message.bbInputUnavailable = true;
          message.input = null;
          if (synthetic) { message.parts = []; }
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
        await api.completed(binding, question.receipt, reply.id, content).catch(() => undefined);
      }
    }
  }
  return studyByTurn;
}
