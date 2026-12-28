import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { KbFigures, KbJob, KbMaterial } from '../../api/kb/types.gen';
import { useScrollTarget } from '../document/useScrollTarget';
import { useLoad } from '../document/useLoad';
import { usePrefs, useServices } from '../state/context';
import { Button, IconButton, Segmented } from '../ui';
import { MaterialContent } from './MaterialContent';
import { ClipArea } from '../media/ClipArea';
import { Figures } from '../media/Figures';
import { useClips } from '../media/useClips';
import { ReadScans } from './ReadScans';
import { FragmentSpan, Transcript } from './Transcript';
import type { TranscriptProps } from './Transcript';
import './documentReader.css';

declare global {
  interface ElementEventMap {
    'skaz-go-page': CustomEvent<number>;
  }
}

export function TextSettings({ original = true }: { original?: boolean }) {
  const { prefs } = useServices();
  const font = usePrefs((s) => s.readerFont);
  const size = usePrefs((s) => s.readerSize);
  const measure = usePrefs((s) => s.readerMeasure);
  const set = prefs.getState().set;
  return <details className="kb-text-settings"><summary className="r50-ib rdr-tb rdr-tb--aa" aria-label="Text settings">Aa</summary>
    <div>
      <div>Size
        <IconButton icon="minus" label="Smaller" disabled={size <= 13} onClick={() => set({ readerSize: size - 1 })} />
        {size}
        <IconButton icon="plus" label="Larger" disabled={size >= 30} onClick={() => set({ readerSize: size + 1 })} />
      </div>
      <div>View <Segmented label="Reading view" value={usePrefs(s => s.readerView)} onChange={readerView => set({ readerView })}
        options={[{value:'book',label:'Book'}, {value:'paper', label:'Article'}, ...(original ? [{value:'original' as const, label:'Original'}] : [])]} /></div>
      <div>Typeface <Segmented label="Typeface" value={font} onChange={(readerFont) => set({ readerFont })}
        options={[{ value: 'serif', label: 'Serif' }, { value: 'sans', label: 'Sans' }]} /></div>
      <div>Line <Segmented label="Line length" size="sm" value={measure} onChange={(readerMeasure) => set({ readerMeasure })}
        options={[{ value: 'narrow', label: 'Narrow' }, { value: 'medium', label: 'Medium' }, { value: 'wide', label: 'Wide' }]} /></div>
    </div>
  </details>;
}

function PaperPage({ material, page, children, loadFigures }: {
  material: KbMaterial; page: number; children: ReactNode; loadFigures: () => Promise<KbFigures>;
}) {
  const { client } = useServices();
  const zoom = usePrefs((s) => s.readerZoom);
  const { state, reload } = useLoad(material.id + '/' + page, () => client.call('GET /kb/materials/{material_id}/pages/{page}',
    { path: { material_id: material.id, page }, query: { width: 1800 } }));
  return <section data-reader-page={page} aria-label={'Paper page ' + page} className="kb-paper-page">
    {state.value && <div className="kb-paper-scroll"><div style={{ width: zoom + '%' }}>
      <ClipArea material={material} page={page}>
        <img src={state.value.image} alt={'Page ' + page} width={state.value.width} height={state.value.height} />
      </ClipArea>
    </div></div>}
    {state.value && <Figures key={page} material={material} image={state.value} load={loadFigures} />}
    {state.load === 'error' && <p role="alert">{state.error} <Button size="sm" onClick={reload}>Try again</Button></p>}
    {state.load === 'loading' && <p role="status">Opening page…</p>}
    {children}
  </section>;
}

export function DocumentReader(props: TranscriptProps & { jobs: Array<KbJob>; reload: () => void }) {
  const { material } = props;
  const { prefs, client } = useServices();
  const zoom = usePrefs((s) => s.readerZoom);
  const view = usePrefs((s) => s.readerView);
  const font = usePrefs((s) => s.readerFont);
  const size = usePrefs((s) => s.readerSize);
  const measure = usePrefs((s) => s.readerMeasure);
  const root = useRef<HTMLDivElement>(null);
  const { seg } = props.target;
  const [position, move] = useState(() => ({
    seg, fragments: material.fragments, page: material.fragments.find((f) => f.seg === seg)?.page ?? 1,
  }));
  const { page } = position;
  if (position.seg !== seg || position.fragments !== material.fragments) {
    move({ seg, fragments: material.fragments, page: material.fragments.find((f) => f.seg === seg)?.page ?? page });
  }
  const display = useLoad(material.id, () => client.call('GET /kb/materials/{material_id}/display',
    { path: { material_id: material.id }, query: { page: 1 } }));
  // Share both the in-flight request and the result across page turns and both sides of a spread.
  // A text-only session never requests a layout. A failed listing can be retried.
  const listing = useRef<{ key: string; result: Promise<KbFigures> }>();
  const loadFigures = () => {
    const key = material.id + '/' + (material.origin?.sha256 ?? '');
    if (listing.current?.key === key) { return listing.current.result; }
    const result = client.call('GET /kb/materials/{material_id}/figures', { path: { material_id: material.id } })
      .catch((error: unknown) => {
        if (listing.current?.result === result) { listing.current = undefined; }
        throw error;
      });
    listing.current = { key, result };
    return result;
  };
  const pages = display.state.value?.page_count ?? material.fragments.at(-1)?.page ?? 1;
  const [side, setSide] = useState(false);
  const spread = view === 'book' && props.sideBySide;
  const step = spread ? 2 : 1;

  useEffect(() => {
    const container = root.current?.closest('.kb-doc__body');
    if (!container) { return; }
    const jump = (event: CustomEvent<number>) => {
      const target = event.detail;
      if (target >= 1 && target <= pages) { move({ page: target, seg, fragments: material.fragments }); }
    };
    container.addEventListener('skaz-go-page', jump);
    return () => container.removeEventListener('skaz-go-page', jump);
  }, [pages, seg, material.fragments]);

  function words(number: number) {
    const fragments = material.fragments.filter((f) => f.page === number || (!f.page && number === 1));
    return fragments.length ? <Transcript {...props} material={{ ...material, fragments }} /> : null;
  }
  function turn(to: number) {
    move({ page: Math.min(pages, Math.max(1, to)), seg, fragments: material.fragments });
    root.current?.scrollIntoView?.({ block: 'start' });
  }
  return <div className="kb-document-reader" ref={root} data-view={view} data-measure={measure}>
    <div role="toolbar" aria-label="Reader tools" className="kb-book-tools">
      <Segmented label="Reading view" size="sm" value={view} onChange={(readerView) => prefs.getState().set({ readerView })}
        options={[{ value: 'book', label: 'Book' }, { value: 'paper', label: 'Paper' }, { value: 'original', label: 'Illustrated' }]} />
      {view === 'book' && <TextSettings />}
      {view === 'paper' && <>
        <IconButton icon="minus" label="Zoom out" disabled={zoom <= 50} onClick={() => prefs.getState().set({ readerZoom: zoom - 10 })} />
        <Button size="sm" variant="quiet" onClick={() => prefs.getState().set({ readerZoom: 100 })}>{zoom}%</Button>
        <IconButton icon="plus" label="Zoom in" disabled={zoom >= 250} onClick={() => prefs.getState().set({ readerZoom: zoom + 10 })} />
      </>}
      <IconButton icon="about" label="About this material" aria-expanded={side} onClick={() => setSide(!side)} />
    </div>
    {side && <div className="kb-paper-info"><b>{material.title}</b>
      <p>{material.origin?.file_name ?? material.origin?.url}</p><p>{pages} pages · {material.folder_name}</p></div>}
    {display.state.load === 'error' && <p role="alert">{display.state.error} <Button onClick={display.reload}>Try again</Button></p>}
    {display.state.value && (material.kind === 'pdf' || material.kind === 'book')
      && <ReadScans key={material.id} material={material} display={display.state.value} first={page} step={step}
        jobs={props.jobs} reload={props.reload} />}
    {view === 'original' ? <MaterialContent id={material.id} title={material.title} /> : <>
      {view === 'paper' ? <PaperPage material={material} page={page} loadFigures={loadFigures}>{words(page)}</PaperPage> :
        <div className="kb-book-spread" style={{ fontFamily: font === 'serif' ? 'Georgia, serif' : 'var(--kb-font)', fontSize: size }}>
          {Array.from({ length: Math.min(step, pages - page + 1) }, (_, i) => page + i).map((n) => (
            <div data-reader-page={n} key={n}>{words(n) ??
              <PaperPage material={material} page={n} loadFigures={loadFigures}>{null}</PaperPage>}</div>
          ))}
        </div>}
      <div className="kb-book-position">
        <IconButton icon="chevronLeft" label="Previous page" disabled={page === 1} onClick={() => turn(page - step)} />
        <input type="range" min={1} max={pages} value={page} aria-label="Position in the book" onChange={(e) => turn(Number(e.target.value))} />
        <span>page {page} of {pages}</span>
        <IconButton icon="chevronRight" label="Next page" disabled={page + step > pages} onClick={() => turn(page + step)} />
      </div>
    </>}
  </div>;
}

export function SlideReader(props: TranscriptProps & { nonce: number }) {
  const { material, target, nonce } = props;
  const { client } = useServices();
  const clips = useClips(material.id);
  const root = useRef<HTMLDivElement>(null);
  const page = material.fragments.find((f) => f.seg === target.seg)?.page;
  const [manual, select] = useState<{ index: number; nonce: number } | null>(null);
  const [pages, setPages] = useState(false);
  const { state, reload } = useLoad(material.id, () => client.call('GET /kb/materials/{material_id}/slides',
    { path: { material_id: material.id } }));
  const slides = state.value?.slides ?? [];
  const index = manual?.nonce === nonce ? manual.index : Math.max(0, slides.findIndex((slide) => slide.n === page));
  const setIndex = (value: number) => select({ index: value, nonce });
  const current = slides[index];
  const fragments = material.fragments.filter((f) => f.page === current?.n);
  // Slide images arrive after the material panel's initial scroll attempt.
  useScrollTarget(root, target.seg ? 'seg-' + target.seg : null, nonce, !!current && current.n === page);
  const saved = clips.items.find((clip) => clip.target.kind === 'slide' && clip.target.slide === current?.n);
  if (pages) { return <><Button size="sm" onClick={() => setPages(false)}>Slides</Button>
    <MaterialContent id={material.id} title={material.title} /></>; }
  if (state.load === 'error') {
    return <p role="alert">{state.error} <Button onClick={reload}>Try again</Button>
      <Button onClick={() => setPages(true)}>Open as pages</Button></p>;
  }
  if (!current) { return <p role="status">{state.value ? 'This presentation has no slides.' : 'Opening slides…'}</p>; }
  return <div className="kb-slides" ref={root}>
    <nav className="m52s__thumbs" aria-label="Slides">{slides.map((slide, i) => <button type="button" key={slide.n} aria-label={'Slide ' + slide.n}
      aria-current={i === index} onClick={() => setIndex(i)}>
      <img src={slide.image} alt="" loading="lazy" />{slide.n}</button>)}</nav>
    <section className="m52s"><div className="m52s__wrap">
      <ClipArea material={material} slide={current.n}>
        <img src={current.image} alt={current.title || 'Slide ' + current.n} />
      </ClipArea></div>
      <div className="kb-book-tools">
        <IconButton icon="chevronLeft" label="Previous slide" disabled={!index} onClick={() => setIndex(index - 1)} />
        <span>{current.n} / {slides.length}</span>
        <Button disabled={clips.busy || clips.loading} size="sm" aria-pressed={!!saved}
          onClick={() => saved ? void clips.remove(saved) : void clips.save({
            title: current.title || 'Slide ' + current.n, target: { kind: 'slide', slide: current.n },
          })}>{saved ? 'Remove saved slide' : 'Save slide'}</Button>
        <IconButton icon="chevronRight" label="Next slide" disabled={index + 1 >= slides.length} onClick={() => setIndex(index + 1)} />
      </div>
      {current.text && (fragments.map((f) => f.text).join('\n') === current.text
        ? fragments.map((f) => <p key={f.id}><FragmentSpan fragment={f} props={props} translation={null} /></p>)
        : <p>{current.text}</p>)}
      {current.notes && <details className="m52s__notes" open><summary>Speaker notes</summary><p>{current.notes}</p></details>}
    </section>
  </div>;
}
