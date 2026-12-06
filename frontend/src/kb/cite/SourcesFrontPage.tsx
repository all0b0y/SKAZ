import { useMemo, useRef } from 'react';
import { answerCitations } from '../chat/Message';
import { PaperMast } from '../document/PaperMast';
import { ReaderPanelHeader } from '../document/readerSurface041/ReaderPanelHeader';
import { useReaderFocus } from '../document/readerSurface041/useReaderFocus';
import { useScrollTarget } from '../document/useScrollTarget';
import { useChats } from '../state/context';
import type { RightView } from '../state/document';
import { SourceCard } from './SourceCard';
import { indexSources } from './sources';
import type { SourceEntry } from './sources';

export function SourcesFrontPage({ view }: { view: Extract<RightView, { kind: 'sources' }> }) {
  const message = useChats(s => s.chats[view.chatId]?.chat?.messages.find(m => m.id === view.messageId));
  const entries = useMemo(() => indexSources(message ? answerCitations(message.parts) : []).list, [message]);
  const body = useRef<HTMLDivElement>(null);
  const primary = view.citations?.[0];
  const key = primary ? 'source-' + primary.material_id : null;
  useReaderFocus(body, view.nonce, true, key);
  useScrollTarget(body, key, view.nonce, true);
  const card = (entry: SourceEntry) => {
    const citation = primary?.material_id === entry.key ? primary : entry.quotes[0];
    return citation && <SourceCard key={entry.key} entry={entry} citation={citation} occurrences={primary?.material_id === entry.key ? view.citations : undefined} scope={JSON.stringify(['answer', view.chatId, view.messageId])} />;
  };
  return <>
    <ReaderPanelHeader typeLabel="Sources · this answer" />
    <div className="kb-doc__body kb-paper-body" ref={body}>
      <article className="kb-paper" aria-label="Sources · this answer">
        <PaperMast title="Sources" heading meta={message && ['Answer', new Date(message.created_at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }), entries.length + (entries.length === 1 ? ' material' : ' materials')].join(' · ')} />
        {entries[0] && <div className="kb-paper-lead">{card(entries[0])}</div>}
        {entries.length > 1 && <div className="kb-paper-columns">{entries.slice(1, 3).map(card)}</div>}
        {entries.length > 3 && <section className="kb-paper-brief" aria-label="In brief"><h3>In brief</h3>{entries.slice(3).map(card)}</section>}
        {!entries.length && <p>This answer has no available citations.</p>}
      </article>
    </div>
  </>;
}
