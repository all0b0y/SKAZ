import { useCallback, useEffect, useState } from 'react';
import type { KbAgent } from '../../api/kb/types.gen';
import { errorText } from '../api/client';
import type { EngineId } from '../api/names';
import { useServices } from '../state/context';

export function usePersonalAgent(chatId: string | null, engine: EngineId | undefined, active: boolean) {
  const { client } = useServices();
  const [revision, bump] = useState(0);
  const [reply, setReply] = useState<{ key: string; agent?: KbAgent; error?: string }>();
  const key = active && engine && chatId ? `${chatId}/${engine}/${revision}` : null;
  useEffect(() => {
    if (!key || !chatId) { setReply(undefined); return; }
    let live = true;
    void client.call('GET /kb/chats/{chat_id}/profile', { path: { chat_id: chatId }, query: { refresh: revision > 0 } })
      .then((agent) => { if (live && agent.id === engine) { setReply({ key, agent }); } })
      .catch((e: unknown) => { if (live) { setReply({ key, error: errorText(e) }); } });
    return () => { live = false; };
  }, [key, chatId, engine, revision, client]);
  const recheck = useCallback(() => bump(n => n + 1), []);
  return { agent: reply?.key === key ? reply?.agent : undefined,
    error: reply?.key === key ? reply?.error : undefined, recheck };
}
