import { PaperIcon } from '../paper/Icon';
import { useEffect, useState } from 'react';
import type { RefObject } from 'react';
import type { KbBookmarkCreate, KbMaterial } from '../../api/kb/types.gen';
import { rememberProgress } from '../materials/MaterialStats';
import { useLibrary, useServices } from '../state/context';
import { errorText } from '../api/client';
import { useLoad } from '../document/useLoad';
import { Button, IconButton } from '../ui';
import { AnnotationEditor, AnnotationList } from './Annotations';
import type { useAnnotations } from './Annotations';
import './reader.css';

interface Props {
  paper?: { book: boolean; side: boolean; setSide: (on: boolean) => void; back: () => void;
    chapter: string; tools: React.ReactNode; end: React.ReactNode };
  annotations: ReturnType<typeof useAnnotations>;
  material: KbMaterial;
  body: RefObject<HTMLDivElement>;
}

function location(material: KbMaterial, node?: HTMLElement): KbBookmarkCreate {
  const fragment = (node?.dataset.seg ? material.fragments.find((f) => f.seg === Number(node.dataset.seg)) : null)
    ?? material.fragments[0];
  const page = node?.dataset.readerPage ? Number(node.dataset.readerPage) : fragment?.page ?? null;
  return { page, fragment_id: page === null ? fragment?.id ?? null : null };
}

export function ReaderTools({ material, body, annotations, paper }: Props) {
  const { client } = useServices();
  const root = useLibrary(s => s.library?.root);
  const path = { material_id: material.id };
  const { state, set, reload } = useLoad(material.id, () => client.call('GET /kb/materials/{material_id}/bookmarks', { path }));
  const [current, setCurrent] = useState(() => location(material));
  const [panel, setPanel] = useState<'Contents' | 'Bookmarks' | 'Highlights' | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const rows = state.value?.bookmarks ?? [];
  const selected = rows.find((b) => b.page === current.page && b.fragment_id === current.fragment_id);

  useEffect(() => {
    const pane = body.current;
    if (!pane) { return; }
    if (paper?.book) {
      const position = (e: Event) => { if (e.target instanceof HTMLElement) { setCurrent(location(material, e.target)); } };
      pane.addEventListener('paper-position', position);
      return () => pane.removeEventListener('paper-position', position);
    }
    let targets: Array<HTMLElement> = [];
    function readPosition() {
      if (!pane?.clientHeight) { return; }
      const edge = pane.getBoundingClientRect().top + 24;
      let lo = 0;
      let hi = targets.length - 1;
      while (lo < hi) {
        const mid = Math.floor((lo + hi) / 2);
        const target = targets[mid];
        if (!target) { return; }
        if (target.getBoundingClientRect().bottom < edge) { lo = mid + 1; } else { hi = mid; }
      }
      const next = location(material, targets[lo]);
      setCurrent((prev) => prev.page === next.page && prev.fragment_id === next.fragment_id ? prev : next);
    }
    function refresh() {
      if (!pane) { return; }
      targets = Array.from(pane.querySelectorAll<HTMLElement>('[data-reader-page]'));
      if (!targets.length) { targets = Array.from(pane.querySelectorAll<HTMLElement>('[data-seg]:not([data-excluded])')); }
      if (targets.length) { readPosition(); }
      if (!pane?.clientHeight && targets[0]?.dataset.readerPage) { setCurrent(location(material, targets[0])); }
    }
    refresh();
    const scroller = pane.querySelector(".r50p__view") || pane;
    const observer = new MutationObserver(refresh);
    observer.observe(pane, { childList: true, subtree: true });
    scroller.addEventListener('scroll', readPosition, { passive: true });
    return () => { observer.disconnect(); scroller.removeEventListener('scroll', readPosition); };
  }, [body, material, paper?.book]);

  useEffect(() => {
    const pages = [...new Set(material.fragments.flatMap(f => f.page === null ? [] : [f.page]))];
    const index = current.page !== null && current.page !== undefined
      ? pages.indexOf(current.page) : material.fragments.findIndex(f => f.id === current.fragment_id);
    const total = current.page != null ? pages.length : material.fragments.length;
    if (!paper?.book && index !== -1 && body.current?.clientHeight) {
      rememberProgress(root, material.id, index / Math.max(1, total - 1));
    }
  }, [root, material, body, current, paper?.book]);

  async function toggle() {
    setError('');
    setBusy(true);
    try {
      if (selected) {
        await client.call('DELETE /kb/materials/{material_id}/bookmarks/{bookmark_id}',
          { path: { ...path, bookmark_id: selected.id } });
        set({ bookmarks: rows.filter((b) => b.id !== selected.id) });
      } else {
        const saved = await client.call('POST /kb/materials/{material_id}/bookmarks', { path, body: current });
        set({ bookmarks: [...rows, saved] });
      }
    } catch (error_) { setError(errorText(error_)); reload(); }
    finally { setBusy(false); }
  }

  function jump(to: KbBookmarkCreate) {
    const fragment = material.fragments.find((f) => to.fragment_id ? f.id === to.fragment_id : f.page === to.page);
    const element = body.current?.querySelector<HTMLElement>(
      to.page === null ? '[data-seg="' + fragment?.seg + '"]' : '[data-reader-page="' + to.page + '"],[data-seg="' + fragment?.seg + '"]');
    const book = body.current?.querySelector<HTMLElement>('.kb-document-reader');
    if (paper?.book && element) {
      element.dispatchEvent(new Event('paper-jump', { bubbles: true }));
    } else if (to.page && book && book.dataset.view !== 'original') {
      body.current?.dispatchEvent(new CustomEvent('skaz-go-page', { detail: to.page }));
      book.scrollIntoView?.({ block: 'start' });
    } else if (element) { element.scrollIntoView?.({ block: 'start' }); }
    else { setError('This passage could not be found.'); return; }
    setCurrent(to.page === null ? to : { page: to.page, fragment_id: null });
    setError('');
    if (!paper) { setPanel(null); }
  }
  const order = (b: KbBookmarkCreate) => material.fragments.findIndex((f) =>
    b.fragment_id ? f.id === b.fragment_id : f.page === b.page);
  const contents = material.fragments.filter((f, i, all) =>
    f.role === 'heading' || (f.page !== null ? f.page !== all[i - 1]?.page : i === 0));
  const currentTab = panel ?? (paper?.book ? 'Contents' : 'Highlights');
  const tabs = <>
        <div className={paper && "r50-tabs"} role="tablist" aria-label="Reader">
          {(['Contents', 'Highlights', 'Bookmarks'] as const).map((name) => <button key={name} type="button" role="tab"
            aria-selected={currentTab === name} onClick={() => setPanel(name)}>{name}</button>)}
        </div>
        <div className={paper ? (paper.book ? "r50b__sl" : "r50p__anns") : undefined}>{currentTab === 'Highlights' ? <AnnotationList session={annotations} jump={jump} /> : currentTab === 'Contents' ? contents.map((f) => (
          <button type="button" className="kb-reader-row" key={f.id} onClick={() => jump({ page: f.page, fragment_id: f.id })}>
            <span>{f.text}</span><small>{f.page}</small>
          </button>
        )) : rows.length ? [...rows].sort((a, b) => order(a) - order(b)).map((mark) => (
          <button type="button" key={mark.id} className="kb-reader-row" aria-current={mark.id === selected?.id}
            onClick={() => jump(mark)}>
            <span>{mark.page ? 'Page ' + mark.page : material.fragments[order(mark)]?.text ?? 'Missing passage'}</span>
            <small>{Math.round(Math.max(0, order(mark)) * 100 / Math.max(1, material.fragments.length - 1))}%</small>
          </button>
        )) : <p className="kb-muted">The bookmark button in the bar keeps a page here.</p>}
        </div>
  </>;
  const feedback = <>
      {(error || state.load === 'error') && <div role="alert" className="kb-reader-error">
        {error || (state.load === 'error' && state.error)}
        <Button size="sm" onClick={() => { setError(''); reload(); }}>Reload</Button>
      </div>}
      <AnnotationEditor session={annotations} />
  </>;
  if (paper) {
    return <>
      <header className={paper.book ? 'r50b__top' : 'r50p__tb'}>
        <button className="r50-ib" aria-label="All materials" onClick={paper.back}><PaperIcon name="arrow-left" /></button>
        <button className="r50-ib" aria-label="Contents and bookmarks" aria-expanded={paper.side}
          onClick={() => paper.setSide(!paper.side)}><PaperIcon name={paper.book ? 'list-ordered' : 'panel-left'} /></button>
        {paper.book && <div className="r50b__t"><b>{material.title}</b><span className="r50b__ch">{paper.chapter}</span></div>}
        <button className="r50-ib" aria-label="Bookmark this page" aria-pressed={!!selected}
          disabled={busy || !state.value || (!current.page && !current.fragment_id)} onClick={() => void toggle()}><PaperIcon name="bookmark" /></button>
        {paper.tools}{paper.end}
      </header>
      <aside className={paper.book ? 'r50b__side' : 'r50p__side'} aria-label="Reader navigation">
        {paper.side && tabs}
      </aside>
      {feedback}
    </>;
  }
  return (
    <div className="kb-reader-tools" onKeyDown={(e) => {
      if (panel && e.key === 'Escape') { e.stopPropagation(); setPanel(null); }
    }}>
      <IconButton icon="table" label="Contents and bookmarks" aria-expanded={panel !== null}
        onClick={() => setPanel(panel ? null : 'Contents')} />
      <IconButton icon="bookmark" label="Bookmark this page" active={Boolean(selected)} aria-pressed={Boolean(selected)}
        disabled={busy || !state.value || (!current.page && !current.fragment_id)} onClick={() => void toggle()} />
      {feedback}
      {panel && <aside className="kb-reader-index" aria-label="Reader navigation">{tabs}</aside>}
    </div>
  );
}
