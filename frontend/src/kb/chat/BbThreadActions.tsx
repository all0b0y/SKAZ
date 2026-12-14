import { useEffect, useRef, useState } from 'react';
import type { BbChatQueueItem, BbChatRequest } from '../../api/bbChat';
import { errorText } from '../api/client';
import { useServices } from '../state/context';
import { Button, Modal } from '../ui';

interface Props {
  chatId: string;
  archived: boolean;
  cursor: number;
  working: boolean;
}

/** The existing composer handles ordinary sends. These actions address a specific bound thread. */
export function BbThreadActions({ chatId, archived, cursor, working }: Props) {
  const { chats, bridge } = useServices();
  const [queue, setQueue] = useState<Array<BbChatQueueItem>>([]);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const forkId = useRef<string | null>(null);
  const dispatch = bridge.bbChat;

  useEffect(() => {
    if (!dispatch || archived) { return; }
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    async function read() {
      try {
        const reply = await dispatch?.({ op: 'queue', chatId });
        if (live && reply?.kind === 'queue') { setQueue(reply.items); }
      } catch { /* The active thread retries on its next update. */ }
      if (live && working) { timer = setTimeout(() => { void read(); }, 3000); }
    }
    void read();
    return () => { live = false; clearTimeout(timer); };
  }, [dispatch, chatId, archived, cursor, refresh, working]);

  async function execute(request: BbChatRequest) {
    if (!dispatch || busy) { return; }
    setBusy(true);
    setNotice('');
    try {
      const response = await dispatch(request);
      if (response.kind === 'error') {
        if (request.op === 'fork' && !response.retainRequestId) { forkId.current = null; }
        throw new Error(response.message);
      }
      if (response.kind === 'forked') { forkId.current = null; chats.getState().open(response.chatId); }
      else if (response.kind === 'done') {
        if (request.op === 'queueSend' && response.delivery === 'queued') {
          setNotice('The agent is still working. Your message is in the queue.');
        }
        if (request.op === 'deleteArchived') {
          chats.getState().closeTab(chatId);
          chats.setState((state) => {
            const remaining = { ...state.chats };
            delete remaining[chatId];
            return { chats: remaining, closedTabHistory: state.closedTabHistory.filter((id) => id !== chatId),
              lastClosedTabId: state.closedTabHistory.filter((id) => id !== chatId).at(-1) ?? null };
          });
        } else { await chats.getState().load(chatId); }
      }
      else { throw new Error('Couldn’t confirm this action.'); }
      await chats.getState().loadList();
      setRefresh((value) => value + 1);
    } catch (error) { setNotice(errorText(error)); }
    finally { setBusy(false); }
  }

  if (!dispatch) { return null; }
  return <div className="kb-chat__thread-actions">
    {archived
      ? <>
        <div className="kb-chat-archive">
          <span><b>This chat is archived</b><small>It stays in search. Restore it to keep asking.</small></span>
          <Button size="sm" disabled={busy} onClick={() => setConfirmDelete(true)}>Delete</Button>
          <Button size="sm" variant="fill" disabled={busy} onClick={() => void execute({ op: 'restore', chatId })}>Restore</Button>
        </div>
        <Modal open={confirmDelete} onClose={() => setConfirmDelete(false)} title="Permanently delete this archived chat?">
          <p>This removes this conversation from SKAZ and bb. Pages saved to your wiki stay.</p>
          <Button onClick={() => setConfirmDelete(false)}>Cancel</Button>
          <Button variant="danger" disabled={busy} onClick={() => {
            setConfirmDelete(false);
            void execute({ op: 'deleteArchived', chatId, confirmed: true });
          }}>Delete permanently</Button>
        </Modal>
      </>
      : <>
        <Button size="sm" disabled={busy || working} onClick={() => {
          forkId.current ??= crypto.randomUUID();
          void execute({ op: 'fork', chatId, requestId: forkId.current });
        }}>Branch chat</Button>
        {queue.map((item) => <div key={item.id}>
          <span>Queued · {item.text}</span>
          <Button size="sm" disabled={busy} onClick={() => void execute({ op: 'queueSend', chatId, queuedId: item.id })}>Send now</Button>
          <Button size="sm" disabled={busy} onClick={() => void execute({ op: 'queueDelete', chatId, queuedId: item.id })}>Remove</Button>
        </div>)}
      </>}
    {notice && <p className="kb-notice" role="status">{notice}</p>}
  </div>;
}
