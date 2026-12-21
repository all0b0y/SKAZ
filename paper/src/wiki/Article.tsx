import { AnimalLoader } from '../shared/AnimalLoader';
import { plural } from '../reference/core';
import { PAPER_TOOLS } from './r053.js';
import { Tools } from './Tools';
import { Fragment, lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import { get, go, Icon, Markdown, invalidate, report, send, toast, useData } from '../core';
import { catalogDate } from '../materials/catalog';
import type { Material, Page } from '../materials/catalog';
import type { KbAnnotation, KbBookmark, KbBookmarkCreate, KbBookmarks, KbClip, KbFigure, KbFigures, KbFragment, KbMaterial } from '../types';
import { AnnotationList, markedText, useAnnotations } from './Annotations';
import { Area, ClipCards, useClips } from './Clips';
import { figureTransformKey, pageTransformKey, setImageTransform, useImageTransform } from './imageTransform';
import { materialLabel, materialPath, time, useCatalog } from './data';
import { ReaderActions } from './Reader';
import { Freshness, useRepeats } from './ReadingNotices';
import type { ViewerProps } from './Reader';
import { useScanGap } from './ScanGap';

const Figure = lazy(() => import('./Figure'));
const PageCrop = lazy(() => import('./Figure').then(module => ({ default: module.PageCrop })));
const PageSelection = lazy(() => import('./Figure').then(module => ({ default: module.PageSelection })));

function SavedPageCrop({ materialId, transformKey, page, rect, saved }: {
  saved?:KbClip['orientation'];
  materialId: string; transformKey: string; page: number; rect?: KbFigure['rect'];
}) {
  const { transform } = useImageTransform(transformKey);
  return <PageCrop id={materialId} page={page} rect={rect} transform={saved ?? transform} />;
}
type PositionedFigure = KbFigure & { after_seg?: number | null; hidden_segs?: ReadonlyArray<number> };
type Sheet = { page: number; fragments: Array<KbFragment>; figures: Array<PositionedFigure> };
function split(m: KbMaterial, figures?: KbFigures) {
  const sheets = new Map<number, Sheet>();
  function sheet(page: number) {
    const current = sheets.get(page);
    if (current) {return current;}
    const created:Sheet = {page, fragments: [], figures: []};
    sheets.set(page, created);
    return created;
  }
  let n = 1, chars = 0;
  for (const f of m.fragments) {
    if (typeof f.page === 'number') {n = f.page;}
    else if (chars > 5500 || (sheets.get(n)?.fragments.length ?? 0) >= 60) { n++; chars = 0; }
    sheet(n).fragments.push(f);
    chars += f.text.length;
  }
  figures?.figures.forEach(f => sheet(f.page).figures.push(f));
  m.unreadable_pages?.forEach(p => sheet(p));
  if (!sheets.size) {sheet(1);}
  return [...sheets.values()].sort((a,b) => a.page - b.page);
}

/** Where a transcript passage starts, if the material is timed (audio and recordings). */
const startOf = (f?: KbFragment) => typeof f?.start_ms === 'number' ? f.start_ms : undefined;
const lengthOf = (m: KbMaterial) => m.fragments.reduce((end, f) => Math.max(end, f.end_ms ?? f.start_ms ?? 0), 0);

function Info({ m, meta, pages }: { m: KbMaterial; meta?: Material; pages?: number }) {
  const links = useCatalog(undefined, '', m.id);
  const duration = lengthOf(m);
  const fields: Array<[string, ReactNode]> = [
    ['Title', m.title], ['Authors', meta?.by], ['Source', meta?.source ?? m.origin?.file_name ?? m.origin?.url],
    ['Length', pages ? plural(pages,'page','pages') : duration ? time(duration) : plural(m.fragment_count,'passage','passages')],
  ];
  return <>
    <h3 className="r50p__h">Info</h3>
    <dl className="r50p__info">{fields.map(([name, value]) => <div key={name}><dt>{name}</dt><dd style={{ overflowWrap:'anywhere' }}>{value ?? '—'}</dd></div>)}</dl>
    <h3 className="r50p__h">Cited in</h3>
    <ul className="r50p__cited">
      {links.rows.map(p => <li key={p.id}><button type="button" onClick={() => go('wiki', { p: p.id })}>{p.title}</button></li>)}
      {links.loading && <li className="r50-none"><AnimalLoader size="inline"/> Loading…</li>}
      {!links.rows.length && !links.loading && <li className="r50-none">{links.error || 'Not in the wiki yet'}</li>}
    </ul><div ref={links.tail} style={{height:1}} />
  </>;
}

function SheetView({ sheet, index, active, register, children }: {
  sheet: Sheet; index: number; active: boolean; register: (el: HTMLElement | null, i: number) => void; children: ReactNode;
}) {
  const el = useRef<HTMLElement | null>(null);
  const [height, setHeight] = useState(700);
  useEffect(() => {
    if (!active || !el.current) {return;}
    const target = el.current;
    const observer = new ResizeObserver(() => setHeight(target.offsetHeight));
    observer.observe(target);
    return () => observer.disconnect();
  }, [active]);
  return <section ref={node => { el.current = node; register(node, index); }} className="r50p__sheet" data-page={'p. ' + sheet.page}
    style={{ position:'relative', height: active ? undefined : height }}>
    {active && children}
  </section>;
}

function usePageBookmarks(m:KbMaterial,sheets:Array<Sheet>,current:number) {
  const key = 'reader:bookmarks:' + m.id;
  const path = materialPath(m.id) + '/bookmarks';
  const {data,error,reload} = useData(key,()=>get<KbBookmarks>(path));
  const [busy,setBusy] = useState(false);
  const existing = (data?.bookmarks ?? []).map(mark=>({mark,index:sheets.findIndex(sheet=>
    mark.fragment_id ? sheet.fragments.some(f=>f.id === mark.fragment_id) : sheet.page === mark.page)}));
  const active = existing.find(item=>item.index === current);
  async function add(target:KbBookmarkCreate) {
    try {await send('POST',path,target); invalidate(key);}
    catch (error_) {report(error_);}
  }
  async function toggle() {
    const sheet = sheets[current];
    if (!sheet || busy) {return;}
    setBusy(true);
    try {
      if (!active) {
        const fragment = sheet.fragments[0];
        await add({page:fragment ? fragment.page : sheet.page,fragment_id:fragment?.id ?? null});
      } else {
        const mark = await send<KbBookmark>('DELETE',path + '/' + encodeURIComponent(active.mark.id));
        invalidate(key);
        toast('Bookmark removed','ok',{label:'Undo',onClick:()=>add({page:mark.page,fragment_id:mark.fragment_id})});
      }
    } catch (error_) {report(error_);}
    finally {setBusy(false);}
  }
  return {existing,control:<button type="button" className="r50-ib" aria-pressed={!!active}
    aria-label={active ? 'Remove bookmark' : 'Bookmark page'} disabled={busy || !data || !sheets[current]}
    onClick={()=>void toggle()}><Icon name={active ? 'bookmark' : 'bookmark-plus'}/></button>,
    issue:error && <button type="button" className="lnk" onClick={reload}>Retry bookmarks</button>};
}

export default function Article({ material: m, back, progress, position, seg, at }: ViewerProps) {
  const [side, setSide] = useState(true);
  const [info, setInfo] = useState(true);
  const [tab, setTab] = useState<'ann' | 'toc'>('ann');
  const [filter, setFilter] = useState<KbAnnotation['color']>();
  const [zoom, setZoom] = useState(100);
  const [current, setCurrent] = useState(0);
  const restored = useRef(false);
  const userScrolling = useRef(false);
  const [focus, setFocus] = useState<string>();
  const view = useRef<HTMLElement>(null);
  const nodes = useRef(new Map<number, HTMLElement>());
  const jumped = useRef<string>();
  const clips = useClips(m.id,m.version);
  const doc = m.origin?.display_format === 'document' || m.kind === 'pdf';
  const figures = useData(doc ? 'materials:figures:' + m.id : null, () => get<KbFigures>(materialPath(m.id) + '/figures'));
  const meta = useData('materials:paper:info:' + m.id, () => get<Page<Material>>('/kb/paper/materials', { id: m.id, limit: 1 })).data?.items[0];
  const sheets = useMemo(() => split(m, figures.data), [m, figures.data]);
  const bookmarks = usePageBookmarks(m,sheets,current);
  const { summary, known, hidden, fold, reveal } = useRepeats(m.id,m.fragments);
  const marks = useAnnotations(m, () => { setTab('ann'); setSide(true); setFilter(undefined); }, sheets);
  const scans = useScanGap(m, figures.data);
  const count = Math.max(meta?.pages ?? 0, sheets.at(-1)?.page ?? 1);
  // The catalog's page count comes from passages, excluding trailing scans.
  const pages = doc || meta?.pages ? count : undefined;
  const outline = useMemo(() => m.fragments.filter(f => f.role === 'heading'), [m.fragments]);
  const timed = useMemo(() => m.fragments.some(f => startOf(f) !== undefined), [m.fragments]);
  const sheetMark = (sheet: Sheet) => {
    const start = startOf(sheet.fragments.find(f => startOf(f) !== undefined));
    return timed && start !== undefined ? time(start) : 'p. ' + sheet.page;
  };
  const jumpIndex = useCallback((i: number, fragment?: string) => {
    if (i < 0) {return;}
    if (fragment) {reveal();}
    setCurrent(i);
    requestAnimationFrame(() => {
      const node = nodes.current.get(i);
      if (!node) {return;}
      const target = fragment ? node.querySelector<HTMLElement>(`[data-fragment="${CSS.escape(fragment)}"]`) : null;
      const destination = target ?? node;
      destination.scrollIntoView({ block: target ? 'center' : 'start' });
      destination.tabIndex=-1;
      destination.focus({preventScroll:true});
    });
  }, [reveal]);
  const jump = useCallback((fragment: string) => {
    jumpIndex(sheets.findIndex(s => s.fragments.some(f => f.id === fragment)), fragment);
  }, [jumpIndex, sheets]);
  function show(clip: KbClip) {
    const t = clip.target;
    const index = sheets.findIndex(s => (t.kind === 'figure' && s.figures.some(f => f.id === t.figure_id)) || (t.kind === 'area' && s.page === t.page));
    if (index < 0) {return;}
    if (clip.orientation) {
      if (t.kind==='area' && t.page) {setImageTransform(pageTransformKey(m.id,t.page),clip.orientation);}
      if (t.kind==='figure') {setImageTransform(figureTransformKey(m.id,t.figure_id),clip.orientation);}
    }
    if (t.kind === 'area') {
      marks.setTool('area');
      setFocus(clip.id);
    } else if (t.kind === 'figure' && marks.tool === 'area') {marks.setTool('select');}
    jumpIndex(index);
    if (t.kind === 'figure') {requestAnimationFrame(() => {
      nodes.current.get(index)?.querySelector(`[data-f="${CSS.escape(t.figure_id)}"]`)?.scrollIntoView({block:'center'});
    });}
  }
  useEffect(() => {
    if (!seg && at === undefined) {
      if (!restored.current && !userScrolling.current && typeof position === 'number' && !figures.loading && sheets.length > 0) {
        const node = view.current;
        if (!node) {return;}
        const index = Math.min(sheets.length - 1, Math.floor(position / 100 * sheets.length));
        setCurrent(index);
        const frame = requestAnimationFrame(() => {
          restored.current = true;
          if (!userScrolling.current) {node.scrollTop = (node.scrollHeight - node.clientHeight) * position / 100;}
        });
        return () => cancelAnimationFrame(frame);
      }
      return;
    }
    restored.current = true;
    const key = m.id + ':' + (seg ?? 't' + at);
    if (jumped.current === key) {return;}
    // A time link (t, in ms) lands on the passage being said at that moment.
    const fragment = seg ? m.fragments.find(f => f.id === seg || String(f.seg) === seg)
      : [...m.fragments].reverse().find(f => (startOf(f) ?? Infinity) <= (at ?? 0)) ?? m.fragments[0];
    if (!fragment) {return;}
    const frame = requestAnimationFrame(() => { jumped.current = key; jump(fragment.id); });
    return () => cancelAnimationFrame(frame);
  }, [seg, at, m.id, m.fragments, jump, position, figures.loading, sheets.length]);
  useEffect(() => {
    const root = view.current;
    if (!root) {return;}
    let observer: IntersectionObserver | undefined;
    const resize = new ResizeObserver(() => {
      observer?.disconnect();
      const height = root.clientHeight;
      observer = new IntersectionObserver(entries => {
        for (const entry of entries) {if (entry.isIntersecting) {
          const index = Number(entry.target.getAttribute('data-sheet-index'));
          if (Number.isFinite(index)) {setCurrent(index);}
        }}
      }, { root, rootMargin:'-' + Math.floor(height * .3) + 'px 0px -' + Math.floor(height * .6) + 'px 0px' });
      nodes.current.forEach((node, i) => { node.dataset.sheetIndex = String(i); observer?.observe(node); });
    });
    resize.observe(root);
    return () => { resize.disconnect(); observer?.disconnect(); };
  }, [sheets]);
  function body(sheet: Sheet, i: number) {
    if (doc && marks.tool === 'area') {return <>
      <Suspense fallback={i === current ? <AnimalLoader size="panel"/> : null}><PageSelection m={m} page={sheet.page} figures={sheet.figures} clips={clips}
        focus={clips.rows.find(c=>c.id === focus)} clear={()=>setFocus(undefined)} /></Suspense>
      <footer>p. {sheet.page}</footer>
    </>;}
    const hiddenByFigures = new Set(sheet.figures.flatMap(fig => fig.hidden_segs ?? []));
    const pageText = sheet.figures.length
      ? sheet.fragments.filter(f => !hidden(f) && !hiddenByFigures.has(f.seg)).map(f => f.text).join('\n')
      : '';
    const sheetSegs = new Set(sheet.fragments.map(f => f.seg));
    const figuresBefore = sheet.figures.filter(fig => fig.after_seg === 0);
    const figuresBySeg = new Map<number, Array<PositionedFigure>>();
    const figuresAfter: Array<PositionedFigure> = [];
    for (const fig of sheet.figures) {
      if (fig.after_seg === 0) {continue;}
      if (typeof fig.after_seg === 'number' && sheetSegs.has(fig.after_seg)) {
        const list = figuresBySeg.get(fig.after_seg);
        if (list) {list.push(fig);}
        else {figuresBySeg.set(fig.after_seg, [fig]);}
      } else {
        figuresAfter.push(fig);
      }
    }
    const renderFigure = (fig: PositionedFigure) => <div className="rdr-b" key={fig.id}><Suspense fallback={<p className="t-meta"><AnimalLoader size="icon"/> Reading figure…</p>}>
      <Figure material={m} figure={fig} clips={clips} pageText={pageText} />
    </Suspense></div>;
    return <>
      <div className="r50p__txt">
        {!i && <header className="rdr-head">
          <p className="rdr-kicker">{materialLabel[m.kind]}{pages ? ' · ' + plural(pages,'page','pages') : ''}</p>
          <h1 className="rdr-title">{m.title}</h1>
          {(meta?.by || meta?.year) && <p className="rdr-by">{[meta?.by, meta && catalogDate(meta)].filter(Boolean).join(' · ')}</p>}
          <Freshness id={m.id} />
          {m.status === 'processing' && <div className="rdr-proc" role="status"><AnimalLoader size="inline"/>Reading · the rest appears here as it is read</div>}
          {figures.error && <p className="t-meta" role="alert">{figures.error.message}</p>}
        </header>}
        <div className={summary ? 'm54-read' : undefined}>
        {!i && summary}
        {figuresBefore.map(renderFigure)}
        {sheet.fragments.map((f, index) => {
          const following = figuresBySeg.get(f.seg);
          if (hiddenByFigures.has(f.seg)) {
            return following?.length ? <Fragment key={f.id}>{following.map(renderFigure)}</Fragment> : null;
          }
          if (hidden(f)) {
            return <Fragment key={f.id}>
              {fold(sheet.fragments,index)}
              {following?.map(renderFigure)}
            </Fragment>;
          }
          const prior = known.get(f.seg);
          const text = markedText(f, marks.byFragment.get(f.id));
          const Tag = f.role === 'heading' ? 'h2' : f.role === 'quote' ? 'blockquote' : f.role === 'code' ? 'pre' : 'p';
          const start = timed ? startOf(f) : undefined;
          return <Fragment key={f.id}><div className={prior !== undefined ? 'rdr-b rep' : 'rdr-b'}
            data-mark={start !== undefined ? time(start) : index === 0 ? 'p. ' + sheet.page : undefined}>
            {start !== undefined ? <span className="rdr-mark rdr-time">{f.speaker && <small>{f.speaker} </small>}{time(start)}</span>
              : !index && !timed && <span className="rdr-mark">p. {sheet.page}</span>}
            {f.role === 'table' || (/\$\$|\\\[/.test(f.text) && !marks.byFragment.has(f.id))
              ? <div data-fragment={f.id} data-rendered="true"><Markdown text={f.text} /></div>
              : <Tag data-fragment={f.id} style={{ whiteSpace:'pre-wrap', overflowWrap:'anywhere' }}>{text}</Tag>}
            {prior && <small>Already in «{prior}»</small>}
          </div>{following?.map(renderFigure)}</Fragment>;
        })}
        </div>
        {scans.first === sheet.page ? scans.gap : m.unreadable_pages?.includes(sheet.page) && <p className="t-meta">SKAZ couldn’t read this page.</p>}
        {figuresAfter.map(renderFigure)}
      </div>
      <footer>{sheetMark(sheet)}{!i && ' · ' + m.title.split(':')[0]}</footer>
      {!doc && marks.tool === 'area' && <Area material={m} clips={clips} onSaveText={marks.saveArea} />}
    </>;
  }
  const size: CSSProperties & {'--rdr-size': string; '--r50-zoom':number} = {'--rdr-size':'15.5px', '--r50-zoom':zoom / 100};
  return <div className="pg rdr-pg r50 r50--paper" data-id={m.id}>
    <div className="rdr r50p" data-font="serif" data-noside={!side || undefined} data-noctx={!info || undefined} data-tool={marks.tool}
      style={size}>
      <div className="r50p__tb" role="toolbar" aria-label="Reader tools">
        <button type="button" className="r50-ib" onClick={back} aria-label="All materials"><Icon name="arrow-left" /></button>
        <button type="button" className="r50-ib" aria-label="Annotations" aria-pressed={side} onClick={() => setSide(!side)}><Icon name="panel-left" /></button>
        <span className="r50p__sep" />
        <div className="r50p__zoom">
          <button type="button" className="r50-ib" aria-label="Zoom out" disabled={zoom <= 70} onClick={() => setZoom(zoom - 10)}><Icon name="minus" /></button>
          <b className="tnum">{zoom}%</b><button type="button" className="r50-ib" aria-label="Zoom in" disabled={zoom >= 160} onClick={() => setZoom(zoom + 10)}><Icon name="plus" /></button>
        </div><span className="r50p__pg tnum">{timed
          ? <><b>{sheets[current] ? sheetMark(sheets[current]) : time(0)}</b> / {time(lengthOf(m))}</>
          : <><b>{sheets[current]?.page ?? 1}</b> / {count}</>}</span><span className="r50p__sep" />
        <Tools tools={PAPER_TOOLS} value={marks.tool} set={value => { setFocus(undefined); marks.setTool(value); }} />
        <button type="button" className="r50p__col" aria-label="Colour" onClick={e => marks.setPalette(marks.palette ? undefined : e.currentTarget)}><i data-c={marks.color} /><Icon name="chevron-down" /></button>
        {bookmarks.control}<span className="sp" /><ReaderActions material={m} />
        <button type="button" className="r50-ib" aria-label="Info" aria-pressed={info} onClick={() => setInfo(!info)}><Icon name="panel-right" /></button>
      </div>
      <aside className="r50p__side" aria-label="Annotations" aria-hidden={!side}>
        {side && <>
          <div className="r50-tabs" role="tablist">
            <button type="button" role="tab" aria-selected={tab === 'ann'} onClick={() => setTab('ann')}>Annotations</button>
            <button type="button" role="tab" aria-selected={tab === 'toc'} onClick={() => setTab('toc')}>Outline</button>
          </div>
          {bookmarks.issue}
          {!!bookmarks.existing.length && <section className="f52-side">
            <h3 className="r50p__h">Bookmarks</h3>
            {bookmarks.existing.map(({mark,index})=><button type="button" key={mark.id} className="lnk"
              disabled={index<0} onClick={()=>jumpIndex(index,mark.fragment_id ?? undefined)}>
              {sheets[index] ? sheetMark(sheets[index]) : 'Location unavailable'}</button>)}
          </section>}
          {tab === 'ann' ? <AnnotationList marks={marks} jump={jump} filter={filter} setFilter={setFilter} /> :
            <div className="r50p__anns"><ol className="r50-toc">
              {outline.length ? outline.map(f => <li key={f.id}><button type="button" onClick={() => jump(f.id)}><span className="t">{f.text}</span><span className="m tnum">{f.page}</span></button></li>)
                : sheets.map((s, i) => <li key={s.page}><button type="button" onClick={() => jumpIndex(i)}><span className="t">{timed ? sheetMark(s) : 'Page ' + s.page}</span></button></li>)}
            </ol></div>}
          <section className="f52-side"><h3 className="r50p__h">Figures &amp; areas <span className="tnum">{clips.rows.length || ''}</span></h3>
            <ClipCards material={m} figures={figures.data?.figures} clips={clips} show={show} empty="Save a figure from its bar, or draw an area with the area tool."
              thumbnail={clip => {
                const t = clip.target;
                const f = t.kind === 'figure' ? figures.data?.figures.find(x => x.id === t.figure_id) : undefined;
                const page = t.kind === 'area' ? t.page : f?.page;
                const transformKey = t.kind === 'figure'
                  ? (f?.source === 'page' && page ? pageTransformKey(m.id, page) : figureTransformKey(m.id, t.figure_id))
                  : (page ? pageTransformKey(m.id, page) : undefined);
                return page && transformKey ? <Suspense fallback={null}>
                  <SavedPageCrop saved={clip.orientation} materialId={m.id} transformKey={transformKey} page={page} rect={t.kind === 'area' ? t.rect : f?.rect} />
                </Suspense> : null;
              }} />
          </section>
        </>}
      </aside>
      <main className="r50p__view" ref={view} tabIndex={0} onWheel={() => {userScrolling.current=true;}}
        onKeyDown={e=>{if (['ArrowDown','ArrowUp','PageUp','PageDown','Home','End',' '].includes(e.key)) {userScrolling.current=true;}}}
        onPointerDown={() => {userScrolling.current=true;}} onTouchStart={() => {userScrolling.current=true;}} onScroll={e => {
        if (!userScrolling.current) {return;}
        const el = e.currentTarget;
        const value = Math.min(100, Math.max(0, el.scrollTop * 100 / Math.max(1, el.scrollHeight - el.clientHeight)));
        progress(value);
      }}>
        <div className="r50p__pages" onMouseUp={e => marks.selection(e.currentTarget)} onClick={marks.click}
          onKeyUp={e => { if (e.key === 'Shift') {marks.selection(e.currentTarget);} }}>
          {sheets.map((sheet,i) => {
            const active = Math.abs(i - current) <= 2;
            return <SheetView key={sheet.page} index={i} active={active} sheet={sheet}
              register={(el,i) => { if (el) {nodes.current.set(i, el);} else {nodes.current.delete(i);} }}>
              {active ? body(sheet, i) : null}
            </SheetView>;
          })}
        </div>
      </main>
      <aside className="r50p__ctx" aria-label="Info" aria-hidden={!info}>{info && <Info m={m} meta={meta} pages={pages} />}</aside>
      {marks.overlays}
    </div>
  </div>;
}
