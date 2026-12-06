import { useRef } from 'react';
import { ReaderPanelHeader } from '../document/readerSurface041/ReaderPanelHeader';
import { useReaderFocus } from '../document/readerSurface041/useReaderFocus';
import { markQuote } from '../document/text';
import { useLoad } from '../document/useLoad';
import { useScrollTarget } from '../document/useScrollTarget';
import { formatTime, KIND_ICON, KIND_LABEL } from '../library/materialMeta';
import { useLibrary, useServices, useUi } from '../state/context';
import type { DocTarget } from '../state/document';
import { Banner, Button, Spinner } from '../ui';

/** A citation reads at most its five-row window. Expanding the material is a separate user action. */
export function PassageView({ target, seg, nonce }: { target: DocTarget; seg: number; nonce: number }) {
  const { client } = useServices();
  const library = useLibrary((s) => s.library);
  const open = useUi((s) => s.openDocument);
  const close = useUi((s) => s.closeDoc);
  const body = useRef<HTMLDivElement>(null);
  const mismatch = !!target.libraryId && library !== null
    && (library.state !== 'ready' || library.library_id !== target.libraryId);
  const key = mismatch ? null : `${library?.library_id ?? ''}:${target.id}:${seg}:${nonce}`;
  const { state, reload } = useLoad(key, () => client.call('GET /kb/materials/{material_id}/passage', {
    path: { material_id: target.id }, query: { seg, library_id: target.libraryId ?? library?.library_id ?? undefined },
  }));
  const passage = !mismatch && state.load === 'ready' ? state.value : null;
  const error = mismatch ? 'Open the library that contains this citation.' : state.load === 'error' ? state.error : null;
  const targetKey = `seg-${seg}`;
  useScrollTarget(body.current, targetKey, nonce, !!passage);
  useReaderFocus(body, nonce, !!passage || !!error, targetKey);
  return <>
    <ReaderPanelHeader typeLabel={passage ? KIND_LABEL[passage.kind] : 'Source passage'}
      typeIcon={passage ? KIND_ICON[passage.kind] : undefined}
      actions={passage?.note_page_id && <Button size="sm" variant="quiet" aria-label="Open the notes" data-reader-action="notes"
        onClick={() => open({ type: 'page', id: passage.note_page_id!, libraryId: target.libraryId }, {
          destination: 'transcript', returnFocus: 'notes', origin: document.activeElement, preserveCloseFocus: true,
        })}>Notes</Button>} />
    <div className="kb-doc__body" ref={body}>
      {error ? <Banner tone="error" title="Couldn’t open this citation." actions={mismatch
        ? <Button size="sm" onClick={close}>Close</Button> : <Button size="sm" onClick={reload}>Try again</Button>}>{error}</Banner>
        : !passage ? <div className="kb-doc__wait"><Spinner label="Opening the passage" /></div>
        : <article className="kb-doc__article kb-mat" data-material-kind={passage.kind}>
          <h2 className="kb-doc__title">{passage.title}</h2>
          {passage.fragments.map((row) => <p key={row.id} data-seg={row.seg} data-target-key={`seg-${row.seg}`}
            className={`kb-seg-frag${seg === row.seg ? ' is-target' : ''}`}>
            <span className="kb-muted">{row.start_ms !== null ? formatTime(row.start_ms) : row.page !== null ? `Page ${row.page}` : `§ ${row.seg}`}{row.speaker ? ` · ${row.speaker}` : ''}</span>{' '}
            {markQuote(row.text, seg === row.seg ? target.quote ?? row.text : null).map((part, i) => part.mark
              ? <mark key={i} className="kb-quote">{part.text}</mark> : <span key={i}>{part.text}</span>)}
          </p>)}
          <Button size="sm" variant="outline" onClick={() => open({ type: 'material', id: target.id, libraryId: target.libraryId }, {
            destination: 'heading', origin: document.activeElement, preserveCloseFocus: true,
          })}>Open full material</Button>
        </article>}
    </div>
  </>;
}
