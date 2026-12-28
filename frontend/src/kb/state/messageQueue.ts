import type { KbMessageInput, KbOpenContext } from '../../api/kb/types.gen';
import type { AgentChoice, ChatsStore } from './chats';
import { errorText } from '../api/client';

interface Submission {
  input: KbMessageInput;
  context: KbOpenContext;
  expectedTarget?: AgentChoice;
  onDelivered: () => void;
}

interface QueuedTurn extends Submission { id: string; busy?: boolean; error?: string }

export interface MessageQueue {
  pendingTurns: Record<string, ReadonlyArray<QueuedTurn>>;
  enqueue: (chatId: string, turn: Submission) => void;
  withdraw: (chatId: string, id: string) => void;
  sendNow: (chatId: string, id: string) => void;
}

/** A chat can accept one turn at a time. Keep its event feed alive across tab changes until the queue drains. */
export function createMessageQueue(store: ChatsStore): MessageQueue {
  let sequence = 0;
  const rows = (chatId: string) => store.getState().pendingTurns[chatId] ?? [];
  const replace = (chatId: string, next: ReadonlyArray<QueuedTurn>) => {
    const pendingTurns = { ...store.getState().pendingTurns };
    if (next.length) { pendingTurns[chatId] = next; }
    else { delete pendingTurns[chatId]; }
    store.setState({ pendingTurns });
  };
  const deliver = async (chatId: string, item: QueuedTurn, interrupt: boolean) => {
    const api = store.getState();
    const chat = api.chats[chatId]?.chat;
    if (!chat || chat.archived || rows(chatId).some((row) => row.busy)) { return; }
    const update = (changes: Partial<QueuedTurn>) => replace(chatId,
      rows(chatId).map((row) => row.id === item.id ? { ...row, ...changes } : row));
    update({ busy: true, error: undefined });
    try {
      if (interrupt) {
        const answer = chat.messages.find((message) => message.role === 'assistant' && message.state === 'streaming');
        if (answer) {
          const stopped = await api.stop(chatId, answer.id);
          if (!stopped.ok) { update({ busy: false, error: stopped.error }); return; }
        }
      }
      const result = await api.send(item.input, item.context, { draftChatId: chatId, expectedTarget: item.expectedTarget });
      if (!result.ok) { update({ busy: false, error: result.error }); return; }
      replace(chatId, rows(chatId).filter((row) => row.id !== item.id));
      item.onDelivered();
    } catch (error) { update({ busy: false, error: errorText(error) }); }
  };

  const watch = (chatId: string) => {
    const release = store.getState().follow(chatId);
    const check = () => {
      const pending = rows(chatId);
      const chat = store.getState().chats[chatId]?.chat;
      if (!chat || !pending.length) {
        unsubscribe();
        release();
        if (pending.length) { replace(chatId, []); }
        return;
      }
      const head = pending[0];
      if (head && !head.error && chat.state === 'idle' && !chat.archived && !pending.some((item) => item.busy)) {
        void deliver(chatId, head, false);
      }
    };
    const unsubscribe = store.subscribe(check);
    check();
  };
  return {
    pendingTurns: {},
    enqueue: (chatId, turn) => {
      const pending = rows(chatId);
      replace(chatId, [...pending, { ...turn, id: String(++sequence) }]);
      if (!pending.length) { watch(chatId); }
    },
    withdraw: (chatId, id) => replace(chatId, rows(chatId).filter((row) => row.id !== id || row.busy)),
    sendNow: (chatId, id) => {
      const item = rows(chatId).find((row) => row.id === id);
      if (item) { void deliver(chatId, item, true); }
    },
  };
}
