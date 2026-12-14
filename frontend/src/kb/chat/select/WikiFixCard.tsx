import { useState } from 'react';
import type { KbWikiFixPart } from '../../../api/kb/types.gen';
import { errorText } from '../../api/client';
import { Button, Icon } from '../../ui';
import { useChats, useServices } from '../../state/context';
import { pageRef, useOpenDocument } from '../../state/document';
import { useAnswerId } from './context';

/**
 * P2 decision 4: under an answer that rechecked items the user marked «That’s wrong» — the agent's
 * correction of a wiki block, before → after. The wiki changes only when the user presses «Fix in
 * wiki», as the user's own edit (the block becomes «edited by you»); a block that changed since is
 * left alone and the card says so. Look: answer-blocks-v3.html («Fix in wiki»).
 */
export function WikiFixCard({ chatId, part }: { chatId: string; part: KbWikiFixPart }) {
  const { client, chats, ui } = useServices();
  const dismissed = useChats((state) => state.dismissedFixes.has(part.id));
  const messageId = useAnswerId();
  const open = useOpenDocument();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [answered, setAnswered] = useState<KbWikiFixPart | null>(null);
  // The click's own answer shows at once; the chat's part_update brings the same.
  const fix = answered && part.status === 'proposed' ? answered : part;
  const apply = async () => {
    if (!messageId || busy) { return; }
    setBusy(true);
    setError(null);
    try {
      const result = await client.call('POST /kb/chats/{chat_id}/messages/{message_id}/wiki-fixes/{fix_id}/apply', {
        path: { chat_id: chatId, message_id: messageId, fix_id: part.id },
      });
      setAnswered(result);
      chats.getState().applyPart(chatId, result);
    } catch (error_) {
      setError(errorText(error_));
    } finally {
      setBusy(false);
    }
  };
  if (dismissed && fix.status === 'proposed') { return null; }
  const openPage = fix.available ? () => open(pageRef(fix.page, fix.block_id)) : undefined;
  return (
    <section className="kb-wikifix" aria-label={`Wiki fix: ${fix.page.title}`} data-status={fix.status}>
      <div className="kb-wikifix__head">
        <span>Wiki</span>
        {openPage ? (
          <button type="button" className="kb-wikifix__page" onClick={openPage} aria-label={`Wiki · ${fix.page.title}`}>A change to «{fix.page.title}»</button>
        ) : <span>A change to «{fix.page.title}»</span>}
      </div>
      {fix.reason && <p className="kb-wikifix__why">{fix.reason}</p>}
      <div className="kb-wikifix__diff" role="group" aria-label="Before and after">
        {fix.status !== 'applied' && <div className="kb-wikifix__was"><span className="kb-visually-hidden">Was</span><del>{fix.before}</del></div>}
        <div className="kb-wikifix__now"><span className="kb-visually-hidden">Now</span><ins>{fix.after}</ins></div>
      </div>
      <div className="kb-wikifix__foot">
        {fix.status === 'proposed' && fix.available && (
          <>
            <Button size="sm" variant="fill" busy={busy} onClick={() => void apply()}>Apply</Button>
            <Button size="sm" variant="quiet" disabled={busy} onClick={() => {
              chats.getState().dismissFix(part.id);
              ui.getState().showToast({ text: 'The page stays as it is', tone: 'done' });
            }}>Not now</Button>
            <span className="kb-visually-hidden">Changes the wiki only when you click</span>
          </>
        )}
        {fix.status === 'proposed' && !fix.available && (
          <span className="kb-wikifix__note" role="note">The page is no longer in the wiki.</span>
        )}
        {fix.status === 'applied' && (
          <span className="kb-wikifix__done" role="status"><Icon name="check" size={14} />Fixed in wiki — edited by you</span>
        )}
        {fix.status === 'stale' && (
          <span className="kb-wikifix__note" role="status">
            <Icon name="warning" size={14} />The page changed since this was proposed — nothing was written.
          </span>
        )}
      </div>
      {error && <p className="kb-inline-error kb-inline-error--flat" role="alert">{error}</p>}
    </section>
  );
}
