import { useMemo, useRef, useState } from 'react';
import { answerCitations } from '../chat/Message';
import { distinct } from '../cite/sources';
import { citationRef, useOpenDocument } from '../state/document';
import { copyToClipboard } from '../../lib/clipboard';
import { ReaderPanelHeader } from '../document/readerSurface041/ReaderPanelHeader';
import { useReaderFocus } from '../document/readerSurface041/useReaderFocus';
import { markQuote } from '../document/text';
import { useLoad } from '../document/useLoad';
import { useScrollTarget } from '../document/useScrollTarget';
import { formatTime, KIND_LABEL } from '../library/materialMeta';
import { useChats, useServices, useUi } from '../state/context';
import type { DocTarget } from '../state/document';
import { Banner, Button, IconButton, Spinner, useCopied } from '../ui';
import { quoteAttrs } from '../ui/Selection';

export function PassageView({ target, seg, nonce, onOpenFull }: {
  target: DocTarget; seg: number; nonce: number; onOpenFull: () => void;
}) {
  const { client, composer, ui } = useServices();
  const [copied, setCopied] = useCopied();
  const [copyError, setCopyError] = useState(false);
  const origin = useUi((s) => s.right?.kind === 'doc' ? s.right.closeFocus?.chatId : undefined);
  const canAsk = useChats((s) => origin && origin === s.currentId && !s.chats[origin]?.chat?.archived
    && s.chats[origin]?.bbSource !== 'legacy' && s.chats[origin]?.bbSource !== 'archive');
  const open = useOpenDocument();
  const messages = useChats((s) => origin ? s.chats[origin]?.chat?.messages : null);
  const citations = useMemo(() => distinct((messages ?? []).flatMap((message) => answerCitations(message.parts)))
    .filter((item) => item.available), [messages]);
  const index = citations.findIndex((item) => item.material_id === target.id && item.seg === seg
    && (item.quote ?? null) === (target.quote ?? null));
  const step = (direction: number) => {
    const citation = citations[(index + direction + citations.length) % citations.length];
    if (citation) { open(citationRef(citation), { destination: 'target', preserveCloseFocus: true }); }
  };
  const body = useRef<HTMLDivElement>(null);
  const { state, reload } = useLoad(`${target.id}:${seg}`, () => client.call('GET /kb/materials/{material_id}/passage', {
    path: { material_id: target.id }, query: { seg },
  }));
  const passage = state.value;
  const cited = passage?.fragments.find((fragment) => fragment.seg === seg);
  const quote = target.quote || cited?.text;
  const key = `seg-${seg}`;
  useScrollTarget(body, key, nonce, !!passage);
  useReaderFocus(body, nonce, !!passage || state.load === 'error', key);
  return <>
    <ReaderPanelHeader typeLabel={passage ? KIND_LABEL[passage.kind] : 'Source passage'}
      actions={index >= 0 && citations.length > 1 && <>
        <IconButton icon="chevronLeft" size="sm" label="Previous source" onClick={() => step(-1)} />
        <IconButton icon="chevronRight" size="sm" label="Next source" onClick={() => step(1)} />
      </>} />
    <div className="kb-doc__body" ref={body}>
      {state.load === 'error'
        ? <Banner tone="error" title="Couldn’t open this citation."
            actions={<Button size="sm" onClick={reload}>Try again</Button>}>{state.error}</Banner>
        : !passage ? <div className="kb-doc__wait"><Spinner label="Opening the passage" /></div>
        : <article className="kb-doc__article kb-mat" data-material-kind={passage.kind}>
            <h2 className="kb-doc__title">{passage.title}</h2>
            {index >= 0 && <p className="kb-muted">Source {index + 1} of {citations.length}</p>}
            {passage.fragments.map((row) => <p key={row.id} data-seg={row.seg} data-target-key={`seg-${row.seg}`}
              className={`kb-seg-frag${row.seg === seg ? ' is-target' : ''}`}>
              <span className="kb-muted">{row.start_ms !== null ? formatTime(row.start_ms)
                : row.page !== null ? `Page ${row.page}` : `§ ${row.seg}`}{row.speaker ? ` · ${row.speaker}` : ''}</span>{' '}
              <span {...quoteAttrs({ source: 'material', id: target.id, seg: row.seg })}>
                {markQuote(row.text, row.seg === seg ? target.quote : null).map((part, i) => part.mark
                  ? <mark key={i} className="kb-quote">{part.text}</mark> : part.text)}
              </span>
            </p>)}
          </article>}
      <div className="kb-passage-actions">
        {quote && canAsk && <Button size="sm" onClick={() => {
          ui.getState().closeDoc();
          composer.getState().push([{ kind: 'quote', quote: { source: 'material', id: target.id, seg, text: quote } }]);
        }}>Ask about this</Button>}
        {quote && <Button size="sm" icon="copy" onClick={() => {
          void copyToClipboard(quote).then((ok) => { setCopied(ok); setCopyError(!ok); });
        }}>{copied ? 'Copied' : 'Copy quote'}</Button>}
        <Button size="sm" variant="outline" onClick={onOpenFull}>Open full material</Button>
      </div>
      {copyError && <p role="alert">Couldn’t copy the quote.</p>}
    </div>
  </>;
}
