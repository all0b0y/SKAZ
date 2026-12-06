import { useEffect, useRef } from 'react';
import { useLibrary, useServices, useUi } from '../state/context';
import { useLoad } from '../document/useLoad';
import { useScrollTarget } from '../document/useScrollTarget';
import { ReaderPanelHeader } from '../document/readerSurface041/ReaderPanelHeader';
import { useReaderFocus } from '../document/readerSurface041/useReaderFocus';
import { PaperMast } from '../document/PaperMast';
import { markQuote } from '../document/text';
import { KIND_ICON, KIND_LABEL } from '../library/materialMeta';
import { quoteAttrs } from '../ui/Selection';
import { Button, Spinner } from '../ui';
import { clock } from '../ui/time';
import { ConceptLinks, useMaterialPages } from './MaterialConcepts';
import { MaterialContent } from './MaterialContent';

export function PassageView({ id, seg, quote, nonce }: { id: string; seg: number; quote?: string | null; nonce: number }) {
  const { client } = useServices();
  const open = useUi(s => s.openDocument);
  const key = 'seg-' + seg;
  const { state, reload } = useLoad(id + ':' + seg, () =>
    client.call('GET /kb/materials/{material_id}/passage', { path: { material_id: id }, query: { seg } }));
  const related = useMaterialPages(id);
  const material = useLibrary(s => s.materials.find(m => m.id === id) ?? s.folderMaterials.find(m => m.id === id));
  const notes = related.filter(p => p.kind === 'note').sort((a, b) => a.title < b.title ? -1 : a.title > b.title ? 1 : 0)[0];
  const body = useRef<HTMLDivElement>(null);
  const passage = state.value;
  useReaderFocus(body, nonce, !!passage || state.load === 'error', key);
  useScrollTarget(body, key, nonce, !!passage);
  useEffect(() => {
    const pane = body.current;
    if (!pane || !passage) { return; }
    const events = new AbortController();
    const stop = () => events.abort();
    for (const type of ['pointerdown', 'keydown', 'wheel', 'touchstart']) {
      pane.addEventListener(type, stop, { capture: true, passive: true, signal: events.signal });
    }
    // A saved image can decode after the text has taken focus. Respect any intervening user scroll.
    pane.addEventListener('load', event => {
      const active = pane.ownerDocument.activeElement;
      if (!event.target || !('tagName' in event.target) || event.target.tagName !== 'IMG' || !active ||
        active.closest('[data-target-key]')?.getAttribute('data-target-key') !== key || !pane.contains(active)) { return; }
      const target = active.getBoundingClientRect(), viewport = pane.getBoundingClientRect();
      if (target.bottom > viewport.bottom || target.top < viewport.top) {
        active.scrollIntoView({ block: 'center', behavior: 'instant' });
      }
    }, { capture: true, signal: events.signal });
    return stop;
  }, [key, nonce, passage]);
  const speech = passage && ['recording', 'audio', 'video', 'video_link'].includes(passage.kind);
  const page = passage?.illustrated ? passage.fragments.find(f => f.seg === seg)?.page ?? undefined : undefined;
  return <>
    <ReaderPanelHeader typeLabel={passage ? KIND_LABEL[passage.kind] : 'Material'} typeIcon={passage ? KIND_ICON[passage.kind] : undefined}
      actions={notes && <Button size="sm" variant="quiet" aria-label="Open the notes" data-reader-action="notes" onClick={event =>
        open({ type: 'page', id: notes.id }, { destination: 'transcript', origin: event.currentTarget, returnFocus: 'notes', preserveCloseFocus: true })}>Notes</Button>} />
    <div ref={body} className="kb-doc__body kb-paper-body">
      {state.load === 'loading' && !passage && <Spinner label="Opening the passage" />}
      {state.load === 'error' && <p role="alert">{state.error} <Button size="sm" onClick={reload}>Try again</Button></p>}
      {passage && <article className="kb-paper kb-paper-material" aria-label={passage.title}>
        <PaperMast title="Material" meta={[KIND_LABEL[passage.kind], material && new Date(material.created_at)
          .toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })].filter(Boolean).join(' · ')} />
        <div className="kb-paper-title"><span className="kb-paper-kicker">{[material?.folder_name, KIND_LABEL[passage.kind]].filter(Boolean).join(' · ')}</span>
          <h2 className="kb-doc__title">{passage.title}</h2></div>
        {(passage.kind === 'image' || page !== undefined) && <MaterialContent id={id} title={passage.title} page={page} quote={quote} />}
        <section className="kb-paper-fragments" aria-label={speech ? 'Transcript' : 'Fragments'}>
          <h3>{speech ? 'Transcript' : 'Fragments'}</h3>
          {passage.fragments.map(f => <div data-target-key={'seg-' + f.seg} data-seg={f.seg} tabIndex={-1} key={f.id}>
            {passage.illustrated && f.page !== null ? <a href={'#page-' + f.page} className="kb-paper-location" aria-label={'Open page ' + f.page}
              onClick={event => {
                event.preventDefault();
                open({ type: 'material', id, seg: f.seg, quote: f.text }, { destination: 'target', origin: event.currentTarget, preserveCloseFocus: true });
              }}>p. {f.page}</a> : <span className="kb-paper-location">{f.start_ms !== null ? clock(f.start_ms) : f.page !== null ? 'p. ' + f.page : f.index !== null ? '¶ ' + f.index : 'Fragment ' + f.seg}</span>}
            <p {...quoteAttrs({ source: 'material', id, seg: f.seg })}>{f.speaker && <small>{f.speaker}</small>}{markQuote(f.text, seg === f.seg ? quote : null).map((part, i) =>
              part.mark ? <mark key={i} className="kb-quote">{part.text}</mark> : part.text)}</p>
          </div>)}
        </section>
        <ConceptLinks pages={related} />
      </article>}
      <Button size="sm" variant="quiet" onClick={event => open({ type: 'material', id, seg, quote },
        { destination: 'target', fullMaterial: true, origin: event.currentTarget, preserveCloseFocus: true })}>Open full material</Button>
    </div>
  </>;
}
