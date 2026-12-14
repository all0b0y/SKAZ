import { useMemo, useState } from 'react';
import type { KbWikiFixPart } from '../../api/kb/types.gen';
import { errorText } from '../api/client';
import { useChats, useServices } from '../state/context';
import { Button } from '../ui';

export interface Proposal {
  part: KbWikiFixPart;
  chatId: string;
  messageId: string;
  title: string;
}

/** Proposals belong to their chat messages. Both views use the same dismissal state. */
export function usePageCorrections(pageId: string) {
  const chats = useChats((s) => s.chats);
  const dismissed = useChats((s) => s.dismissedFixes);
  return useMemo(() => {
    const byBlock = new Map<string, Array<Proposal>>();
    for (const { chat } of Object.values(chats)) {
      if (!chat) { continue; }
      for (const message of chat.messages) {
        for (const part of message.parts) {
          if (part.type !== 'wiki_fix' || part.page.id !== pageId || part.status !== 'proposed' ||
            !part.available || dismissed.has(part.id)) { continue; }
          const list = byBlock.get(part.block_id) ?? [];
          list.push({ part, chatId: chat.id, messageId: message.id, title: chat.title });
          byBlock.set(part.block_id, list);
        }
      }
    }
    return byBlock;
  }, [chats, dismissed, pageId]);
}

export function PageCorrection({ proposal, onChange }: { proposal: Proposal; onChange: () => void }) {
  const { client, chats, ui } = useServices();
  const { part, chatId, messageId, title } = proposal;
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const apply = async () => {
    if (busy) { return; }
    setBusy(true);
    setError(null);
    try {
      // The server compares the original paragraph in the same write that applies the correction.
      const result = await client.call('POST /kb/chats/{chat_id}/messages/{message_id}/wiki-fixes/{fix_id}/apply', {
        path: { chat_id: chatId, message_id: messageId, fix_id: part.id },
      });
      ui.getState().showToast(result.status === 'applied'
        ? { text: 'Correction saved', tone: 'done' }
        : { text: 'The page changed since this was proposed. Nothing was written.', tone: 'problem' });
      onChange();
    } catch (error_) {
      setError(errorText(error_));
    } finally {
      setBusy(false);
    }
  };
  return <div className="wk-fix" data-open={open}>
    <button className="wk-fix__line" type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
      <i className="wk-fix__dot" /><span>A correction is ready for this sentence</span>
      <span className="wk-fix__show">{open ? 'Hide' : 'Show'}</span>
    </button>
    <div className="wk-fix__fold"><div aria-hidden={!open}>
      <div className="wk-fix__new">{part.after}</div>
      <p className="wk-fix__why">{part.reason} · Found while answering “{title}”</p>
      {error && <p className="kb-inline-error" role="alert">{error}</p>}
      <div className="wk-fix__actions">
        <Button variant="fill" size="sm" disabled={!open} busy={busy} onClick={() => void apply()}>Use this sentence</Button>
        <Button variant="quiet" size="sm" disabled={!open || busy} onClick={() => chats.getState().dismissFix(part.id)}>Keep mine</Button>
      </div>
    </div></div>
  </div>;
}
