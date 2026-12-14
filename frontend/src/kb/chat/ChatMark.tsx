import { useEffect, useRef, useState } from 'react';
import type { KbChatSummary } from '../../api/kb/types.gen';
import type { ReactNode } from 'react';
import { useStillIndicators } from '../ui/motionLevel';
import { PaperIcon } from '../paper/Icon';
import { isWaitingForUser } from '../api/permissions';

export type ChatMarkKind = 'waiting' | 'answering' | 'finishing' | 'new' | 'none';

/** `current` = the chat is open in the centre — ChatList's one condition, `useOpenChatKey()` (FIX1 R5). */
export function chatMarkKind(chat: KbChatSummary, current: boolean, finishing: boolean): ChatMarkKind {
  if (isWaitingForUser(chat)) { return 'waiting'; }
  if (current) { return 'none'; }
  if (chat.state === 'answering') { return 'answering'; }
  if (chat.unread) { return finishing ? 'finishing' : 'new'; }
  return 'none';
}

/** Keep a just-finished answer distinct from an older unread one. */
export const FINISH_MS = 800;

/**
 * True for {@link FINISH_MS} after this chat went from answering to done while unread and not open.
 * Never on mount (a chat that was already done shows the plain dot), never for the open chat, and not
 * when indicators are still (motion off or the system's reduced motion): then the dot just appears.
 */
export function useAnswerFinish(chat: KbChatSummary, current: boolean): boolean {
  const still = useStillIndicators();
  const answering = chat.state === 'answering';
  const was = useRef(answering);
  const [finishing, setFinishing] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => {
    const before = was.current;
    was.current = answering;
    if (!before || answering || current || !chat.unread || still) { return; }
    setFinishing(true);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setFinishing(false), FINISH_MS);
  }, [answering, current, chat.unread, still]);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  // Opening the chat (or the mark leaving its state) ends the finish at once.
  return finishing && !current && !answering;
}

const WORD = { answering: 'Working', waiting: 'Waiting for you', finishing: 'Done', new: 'New answer' };

function ChatMark({ kind }: { kind: Exclude<ChatMarkKind, 'none'> }) {
  if (kind === 'answering') { return <span className="sl53i" data-k="pulse" aria-hidden="true"><i /></span>; }
  if (kind === 'waiting') { return <span className="sl53i" data-k="wait" aria-hidden="true"><i /></span>; }
  return <span className="sl53i" data-k="new" aria-hidden="true"><PaperIcon name="message-circle" /><b /></span>;
}

export function useChatMark(chat: KbChatSummary, current: boolean) {
  const finishing = useAnswerFinish(chat, current);
  const kind = chatMarkKind(chat, current, finishing);
  return kind === 'none' ? null : { kind, icon: <ChatMark kind={kind} />, word: WORD[kind] };
}

export function ChatRowButton({ chat, current, icon, onOpen, children }: {
  chat: KbChatSummary; current: boolean; icon: ReactNode; onOpen: () => void; children?: ReactNode;
}) {
  const mark = useChatMark(chat, current);
  return (
    <button type="button" className="sd-row" data-tab-key={chat.id} data-st53={mark?.kind}
      aria-current={current ? 'page' : undefined} onClick={onOpen}>
      {children}
      {mark?.icon ?? icon}
      <span className="t">{chat.title}</span>
      {mark && <> <span className="sr53">{mark.word}</span></>}
    </button>
  );
}
