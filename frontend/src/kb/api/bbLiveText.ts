import type { BbChatMessage, BbChatMessageFragment, BbLiveAssistantText } from '../../api/bbChat';
import type { KbChat, KbMessagePart } from '../../api/kb/types.gen';
import { assistantTurn } from './bbChatClient';

interface PlacedPart { fragment: BbChatMessageFragment; parts: ReadonlyArray<KbMessagePart> }

/** The native timeline owns settled rows. A live item replaces only its own displayed prefix. */
export function showBbLiveText(chat: KbChat, update: BbLiveAssistantText): KbChat {
  if (chat.state !== 'answering') { return chat; }
  const id = `bb-turn:${update.turnId}`;
  const current = chat.messages.find((message) => message.id === id);
  const currentTurn = current && assistantTurn(current);
  if (current && (current.role !== 'assistant' || current.state !== 'streaming' || currentTurn?.turnId !== update.turnId)) { return chat; }
  if (!current && chat.messages.some((message) => message.role === 'assistant' && message.state === 'streaming')) { return chat; }
  const rows = new Map<string, PlacedPart>();
  for (const fragment of currentTurn?.fragments ?? []) {
    rows.set(fragment.id, { fragment, parts: current?.parts.slice(fragment.partStart, fragment.partEnd) ?? [] });
  }
  let modified = false;
  for (const text of update.items) {
    const existing = rows.get(text.fragmentId);
    if ((text.completedSeq !== undefined && chat.cursor >= text.completedSeq)
      || (existing && existing.fragment.sourceSeqEnd > text.lastSeq)
      || (existing?.parts.length === 1 && existing.parts[0]?.type === 'text' && existing.parts[0].text.startsWith(text.text))) { continue; }
    rows.set(text.fragmentId, { fragment: { id: text.fragmentId, sourceSeqStart: text.firstSeq, sourceSeqEnd: text.lastSeq,
      partStart: 0, partEnd: 0 }, parts: [{ type: 'text', text: text.text }] });
    modified = true;
  }
  if (!modified) { return chat; }
  const parts: Array<KbMessagePart> = [];
  const ordered = [...rows.values()].sort((a, b) => a.fragment.sourceSeqStart - b.fragment.sourceSeqStart);
  const fragments = ordered.map(({ fragment, parts: body }) => {
    const partStart = parts.length;
    parts.push(...body);
    return { ...fragment, partStart, partEnd: parts.length };
  });
  const seq = fragments[0]?.sourceSeqStart ?? current?.seq ?? 0;
  const message: BbChatMessage = { id, role: 'assistant', engine: chat.engine, model: chat.model, state: 'streaming',
    created_at: new Date(update.items[0]?.createdAt ?? 0).toISOString(), failure: null, saved_page_id: null, input: null,
    ...current, seq, parts, bbAssistant: { ...currentTurn, turnId: update.turnId, fragments } };
  const messages = chat.messages.filter((row) => row.id !== id);
  messages.push(message);
  messages.sort((a, b) => a.seq - b.seq);
  return { ...chat, messages };
}
