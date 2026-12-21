import type { BbChatMessage } from './bbChat';

export type BbTurn = { id: string; question?: BbChatMessage; answers: Array<BbChatMessage> };
export const turnOrigin = (turn: BbTurn) => (turn.question ?? turn.answers[0])?.bbOriginChatId;

const segmentKey = (row: BbChatMessage, id: string) => JSON.stringify([row.bbOriginChatId, id]);

export function asTurns(messages: ReadonlyArray<BbChatMessage>): Array<BbTurn> {
  const turns: Array<BbTurn> = [];
  // A queued prompt can appear before the preceding answer, or after its own.
  // Resolve the prompt independently of presentation order within each segment.
  const questions = new Map<string, BbTurn>();
  const receipts = new Map<string, BbTurn | undefined>();
  for (const question of messages) {
    if (question.role !== 'user') {continue;}
    const turn: BbTurn = { id: question.id, question, answers: [] };
    questions.set(segmentKey(question, question.id), turn);
    if (question.bbRequestId) {
      const receipt = segmentKey(question, question.bbRequestId);
      receipts.set(receipt, receipts.has(receipt) ? undefined : turn);
    }
  }
  for (const message of messages) {
    if (message.role === 'user') {
      const turn = questions.get(segmentKey(message, message.id));
      if (turn) {turns.push(turn);}
      continue;
    }
    // An explicit missing or conflicting link must never fall back to a
    // neighbouring question. Only legacy rows without links use adjacency.
    const receipt = message.bbAssistant?.requestId;
    const owner = message.bbReplyTo ? questions.get(segmentKey(message, message.bbReplyTo))
      : receipt ? receipts.get(segmentKey(message, receipt)) : turns.at(-1);
    const expected = owner?.question?.bbRequestId;
    if (owner && turnOrigin(owner) === message.bbOriginChatId && (!receipt || !expected || receipt === expected)) {
      owner.answers.push(message);
    } else {turns.push({ id: message.id, answers: [message] });}
  }
  return turns;
}
