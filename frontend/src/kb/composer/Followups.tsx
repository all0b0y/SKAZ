import { useEffect, useRef, useState } from 'react';
import type { KbFollowup } from '../../api/kb/types.gen';
import { errorText } from '../api/client';
import { useServices } from '../state/context';

const labels: Record<KbFollowup['state'], string> = {
  queued: 'Queued after this answer', held: 'Not sent · ready to send', waiting: 'Waiting for the agent to accept input',
  sent: 'Sent as a new message', sending: 'Sending…', delivering: 'Delivering clarification…',
  delivered: 'Accepted in this answer', undelivered: 'Not delivered · this answer ended',
  unknown: 'Delivery not confirmed · not retried', removed: 'Removed',
};

type Props = {
  chatId: string; answer: string | null; draft: string; plain: boolean;
  clear: (submitted: string) => void; active: boolean;
};

export function Followups({ chatId, answer, draft, plain, clear, active }: Props) {
  const { client } = useServices();
  const [rows, setRows] = useState<Array<KbFollowup>>([]);
  const [actionError, setActionError] = useState('');
  const [loadError, setLoadError] = useState('');
  const [busy, setBusy] = useState(false);
  const [revision, changed] = useState(0);
  const pendingRequest = useRef<{ key: string; id: string } | null>(null);
  const working = useRef(false);
  const mounted = useRef(false);
  const waiting = rows.some((r) => ['queued', 'delivering', 'waiting', 'sending'].includes(r.state));
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => {
    if (!active) { return; }
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      try {
        const result = await client.call('GET /kb/chats/{chat_id}/followups', { path: { chat_id: chatId } });
        if (live) { setRows(result); setLoadError(''); }
      } catch (error) { if (live) { setLoadError(errorText(error)); } }
      if (live && waiting) { timer = setTimeout(() => void load(), 1500); }
    };
    void load();
    return () => { live = false; clearTimeout(timer); };
  }, [chatId, answer, client, revision, waiting, active]);

  const mutate = async (op: () => Promise<KbFollowup>) => {
    if (!active || working.current) { return; }
    working.current = true; setBusy(true); setActionError('');
    try {
      const row = await op();
      if (mounted.current) {
        setRows((old) => [...old.filter((v) => v.id !== row.id), row].filter((v) => v.state !== 'removed'));
        changed((n) => n + 1);
      }
    } catch (error) { if (mounted.current) { setActionError(errorText(error)); } }
    finally { working.current = false; if (mounted.current) { setBusy(false); } }
  };
  const add = (kind: 'next' | 'clarify') => {
    if (!answer || !plain || !draft.trim()) { return; }
    const key = JSON.stringify([answer, kind, draft]);
    if (pendingRequest.current?.key !== key) { pendingRequest.current = { key, id: crypto.randomUUID() }; }
    const id = pendingRequest.current.id;
    void mutate(async () => {
      const row = await client.call('POST /kb/chats/{chat_id}/followups', {
        path: { chat_id: chatId }, body: { id, answer_id: answer, kind, text: draft },
      });
      if (mounted.current) { clear(draft); pendingRequest.current = null; }
      return row;
    });
  };
  if (!answer && !rows.length && !actionError && !loadError) { return null; }
  return <section className="kb-followups" aria-label="Chat follow-ups">
    {answer && <div className="kb-followups__actions">
      <button type="button" className="kb-linkbtn" disabled={!plain || !draft.trim() || busy} onClick={() => add('clarify')}>Clarify this answer</button>
      <button type="button" className="kb-linkbtn" disabled={!plain || !draft.trim() || busy} onClick={() => add('next')}>Send next</button>
      {!plain && <span>Follow-ups accept text. Your attachments and selection stay in the draft.</span>}
    </div>}
    {rows.length > 0 && <ul aria-live="polite">{rows.map((r) => <li key={r.id}>
      <span>{r.text}</span> <small>{labels[r.state]}</small>{' '}
      {r.state === 'held' && <button type="button" className="kb-linkbtn" disabled={busy || !!answer || !!loadError} onClick={() => void mutate(() =>
        client.call('POST /kb/chats/{chat_id}/followups/{followup_id}/send', { path: { chat_id: chatId, followup_id: r.id } }))}>Send</button>}
      {['queued','waiting','held','unknown','undelivered'].includes(r.state) && <button type="button" className="kb-linkbtn" disabled={busy || !!loadError} onClick={() => void mutate(() =>
        client.call('POST /kb/chats/{chat_id}/followups/{followup_id}/remove', { path: { chat_id: chatId, followup_id: r.id } }))}>Remove</button>}
    </li>)}</ul>}
    {loadError && <p role="alert">Couldn’t load the queue. {loadError}{' '}
      <button type="button" className="kb-linkbtn" onClick={() => changed((n) => n + 1)}>Reload queue</button>
    </p>}
    {actionError && <p role="alert">{actionError}</p>}
  </section>;
}
