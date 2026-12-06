
import { useServices } from '../../state/context';
import { replyIn, sendRepair } from '../diagramFix';
import type { FixLanguage } from '../diagramFix';
import { useWritableAnswer } from '../select/context';

/** The longest quote the API takes (`KbQuote.text`); the backend reads the stored block anyway. */
const QUOTE_CHARS = 20_000;

/**
 * P1 decision 6: a block that couldn't be drawn asks this chat's agent for a fix — one plain English
 * request the user sees in the chat, sent only when the user presses «Ask the agent to fix», with the
 * reply language of decision 10. No automatic retries.
 *
 * FIX-1 F2.7: the block's data and error are not part of the user's text. The request names the block
 * (a chat quote with the answer's and the block's ids); the backend reads its data and error from the
 * stored answer and gives them to the agent as untrusted data (`chats/context.py` `_block_to_fix`).
 */
export function blockFixRequest(language: FixLanguage): string {
  return 'The block in your answer can’t be drawn. Please send it again as a corrected ```skaz-block'
    + ` (skaz_answer_blocks has its schema); its data and the error are attached. ${replyIn(language)}`;
}

/** No action outside a writable chat answer. */
export function useBlockFix() {
  const services = useServices();
  const origin = useWritableAnswer();
  if (!origin) { return null; }
  return (blockId: string, raw: string) => sendRepair(services, origin, blockFixRequest, blockId, raw.slice(0, QUOTE_CHARS));
}
