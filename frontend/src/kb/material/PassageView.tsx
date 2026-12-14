import { useRef, useState } from 'react';
import { copyToClipboard } from '../../lib/clipboard';
import { ReaderPanelHeader } from '../document/readerSurface041/ReaderPanelHeader';
import { useReaderFocus } from '../document/readerSurface041/useReaderFocus';
import { markQuote } from '../document/text';
import { useLoad } from '../document/useLoad';
import { useScrollTarget } from '../document/useScrollTarget';
import { formatTime, KIND_ICON, KIND_LABEL } from '../library/materialMeta';
import { useChats, useServices, useUi } from '../state/context';
import type { DocTarget } from '../state/document';
import { Banner, Button, Spinner, useCopied } from '../ui';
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
      typeIcon={passage ? KIND_ICON[passage.kind] : undefined} />
    <div className="kb-doc__body" ref={body}>
      {state.load === 'error'
        ? <Banner tone="error" title="Couldn’t open this citation."
            actions={<Button size="sm" onClick={reload}>Try again</Button>}>{state.error}</Banner>
        : !passage ? <div className="kb-doc__wait"><Spinner label="Opening the passage" /></div>
        : <article className="kb-doc__article kb-mat" data-material-kind={passage.kind}>
            <h2 className="kb-doc__title">{passage.title}</h2>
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
