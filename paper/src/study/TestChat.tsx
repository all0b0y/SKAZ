import { useMemo } from 'react';
import { SideChat } from '../chats';
import { BesideContext } from '../chats/beside';
import type { Beside } from '../chats/beside';
import type { KbStudyPart } from '../types';
import { aboutTest } from './besideTest';
import './testChat.css';

export interface ChatState {id?: string; kept: boolean; focus: boolean; prompt?: string}

export default function TestChat({block, index, results, chat, open, used, close}: {
  block: KbStudyPart; index: number; results: boolean; chat: ChatState;
  open: (chatId?: string) => void; used: () => void; close: () => void;
}) {
  const beside = useMemo<Beside>(() => ({about:aboutTest(block, index, results), prompt:chat.prompt, focus:chat.focus, used, open}),
    [block, index, results, chat.prompt, chat.focus, used, open]);
  return <aside className="tst-chat" tabIndex={-1} aria-label="Chat beside the test">
    <BesideContext.Provider value={beside}><SideChat id={chat.id} kept={chat.kept} close={close}/></BesideContext.Provider>
  </aside>;
}
