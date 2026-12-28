import type { BbChatMessage } from './bbChat';

export const bbAssistantMessageId = (turnId: string, inputSeq?: number) =>
  inputSeq === undefined ? `bb-turn:${turnId}` : `bb-input:${inputSeq}:${turnId}`;

/** The first reply keeps its existing preferences. Send now shares its native
 * turn but owns a distinct message, even after a segment is moved to history. */
export function canvasTurnId(message: Pick<BbChatMessage, 'id' | 'bbNativeId' | 'bbAssistant'>) {
  const assistant = message.bbAssistant;
  if (assistant?.inputSeq !== undefined) {return message.bbNativeId ?? message.id;}
  return assistant?.turnId ?? message.id;
}
