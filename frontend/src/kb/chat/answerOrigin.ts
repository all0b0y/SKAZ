import type { KbChat, KbMessageInput } from '../../api/kb/types.gen';
import { chatSendTarget } from '../state/chats';
import type { ChatsStore } from '../state/chats';

/** The answer that owns the control, not whichever tab is current when an async read finishes. */
export interface AnswerOrigin { chatId: string; messageId: string; clientManaged?: boolean }

function visibleAnswer(chats: ChatsStore, origin: AnswerOrigin): KbChat | null {
  const s = chats.getState();
  const chat = s.chats[origin.chatId]?.chat;
  if (origin.clientManaged || s.allTabsClosed || s.currentId !== origin.chatId || !chat || chat.client_managed
    || !chat.messages.some((m) => m.id === origin.messageId && m.role === 'assistant')) { return null; }
  return chat;
}

/** Preparing a request (e.g. loading the reply language) never authorizes a different destination. */
export async function sendFromAnswer(chats: ChatsStore, origin: AnswerOrigin,
  prepare: (chat: KbChat) => KbMessageInput | Promise<KbMessageInput>): Promise<string | null> {
  const chat = visibleAnswer(chats, origin);
  if (!chat) { return 'Open the original chat to ask about this answer.'; }
  const expectedTarget = chatSendTarget(chat);
  const input = await prepare(chat);
  const current = visibleAnswer(chats, origin);
  if (!current) { return 'Open the original chat to ask about this answer.'; }
  if (current.engine !== expectedTarget.engine || current.model !== expectedTarget.model || current.effort !== expectedTarget.effort
    || (current.profile_mode ?? 'skaz') !== expectedTarget.profile_mode) { return 'The chat connection changed. Review it and try again.'; }
  const res = await chats.getState().send(input, {}, { draftChatId: origin.chatId, expectedTarget });
  return res.ok ? null : res.error;
}
