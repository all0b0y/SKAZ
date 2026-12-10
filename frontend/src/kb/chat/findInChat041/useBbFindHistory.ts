import { useEffect, useState } from 'react';
import type { ChatsStore } from '../../state/chats';

/** Find examines rendered messages. Fetch older SDK pages while the user is searching this thread. */
export function useBbFindHistory(store: ChatsStore, chatId: string | null, hasOlder: boolean) {
  const [failure, setFailure] = useState<{ id: string; attempt: number } | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!chatId || !hasOlder) { return; }
    let active = true;
    const id = chatId;
    async function readHistory() {
      const seen = new Set<string>();
      while (active) {
        const state = store.getState();
        const before = state.chats[id]?.bbOlder;
        if (!before || state.currentId !== id) { return; }
        const key = JSON.stringify([before.anchorSeq, before.anchorId]);
        if (seen.has(key) || !state.loadOlder) { throw new Error('Could not continue reading the chat.'); }
        seen.add(key);
        const result = await state.loadOlder(id);
        if (!result.ok) { throw new Error(result.error); }
      }
    }
    void readHistory().catch(() => { if (active) { setFailure({ id, attempt }); } });
    return () => { active = false; };
  }, [store, chatId, hasOlder, attempt]);
  const incomplete = !!chatId && hasOlder;
  const failed = incomplete && failure?.id === chatId && failure.attempt === attempt;
  return { incomplete, failed, retry: () => setAttempt((previous) => previous + 1) };
}
