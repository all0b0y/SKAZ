import { useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from 'react';
import type { KbMaterial } from '../../api/kb/types.gen';
import { KIND_LABEL } from '../library/materialMeta';
import { rememberProgress } from '../materials/MaterialStats';
import { PaperIcon } from '../paper/Icon';
import { useLibrary, usePrefs, useServices, useUi } from '../state/context';
import { useReducedMotion } from '../ui/motionLevel';
import { useLoad } from '../document/useLoad';
import { Popover } from '../ui';
import { TextSettings } from './DocumentReader';
import { ReaderNote } from './ReaderNote';
import { ReaderTools } from './ReaderTools';
import type { useAnnotations } from './Annotations';
import './paperReader.css';

const SPRING = 'linear(0, 0.25 6%, 0.52 13%, 0.74 21%, 0.88 29%, 0.97 38%, 1.015 48%, 1.022 58%, 1.01 72%, 1)';

interface Props {
  body: RefObject<HTMLDivElement>;
  material: KbMaterial;
  annotations: ReturnType<typeof useAnnotations>;
  actions: ReactNode;
  info: ReactNode;
  children: ReactNode;
  ask: () => void;
  target: number | null;
}

export function PaperReader({ body, material, annotations, info, actions, children, ask, target }: Props) {
  const { client, prefs, ui } = useServices();
  const path = useLibrary(s => s.library?.root);
  const view = usePrefs(s => s.readerView);
  const font = usePrefs(s => s.readerFont);
  const size = usePrefs(s => s.readerSize);
  const zoom = usePrefs(s => s.readerZoom);
  const open = useUi(s => s.openDocument);
  const [showInfo, setInfo] = useState(view === 'paper');
  const [side, setSide] = useState(view === 'paper');
  const [tool, setTool] = useState('hl');
  const [colour, setColour] = useState('blue');
  const [picking, pick] = useState(false);
  const colourRef = useRef<HTMLButtonElement>(null);
  const about = useRef<HTMLButtonElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const vw = useRef<HTMLDivElement>(null);
  const cols = useRef<HTMLDivElement>(null);
  const book = view === 'book';
  const reduced = useReducedMotion();
  const [pos, update] = useState({ page: 0, pages: 1, at: '', chapter: '', ticks: [] as Array<{ label: string; page: number }> });
  const turnTo = useRef<(to: number) => void>(() => undefined);
  const { state, reload } = useLoad(material.id, async () =>
    (await client.call('GET /kb/wiki/pages')).filter(p => p.sources.includes(material.id)));
  const cited = <><h3 className="r50p__h">Cited in</h3><ul className="r50p__cited">
    {state.value?.map(p => <li key={p.id}><button onClick={() => open({ type: 'page', id: p.id })}>{p.title}</button></li>)}
    {state.value?.length === 0 && <li className="r50-none">Not in the wiki yet</li>}
    {state.load === 'error' && <li><button onClick={reload}>Couldn’t load citations. Try again</button></li>}
  </ul></>;

  // reader50.js bookMount, lay, ticks and turn. Keep the text in the same DOM for selections.
  useLayoutEffect(() => {
    const el = root.current, viewport = vw.current, container = cols.current;
    if (!book || !el || !viewport || !container) { return; }
    let page = 0, pages = 1, step = 0, timer = 0;
    const marks = () => Array.from(container.querySelectorAll<HTMLElement>('[data-seg]'));
    const pageOf = (node: HTMLElement) => Math.floor((node.getBoundingClientRect().left - container.getBoundingClientRect().left) / step);
    function turn(to: number, anim = true) {
      if (!container || !viewport || !step) { return; }
      const before = page;
      page = Math.min(pages - 1, Math.max(0, to));
      const x = -page * step;
      if (anim && !reduced && before !== page) {
        container.animate([{ transform: `translateX(${-before * step}px)` }, { transform: `translateX(${x}px)` }], { duration: 420, easing: SPRING });
        const sh = document.createElement('i');
        sh.className = `r50b__sweep r50b__sweep--${page > before ? 'f' : 'b'}`;
        viewport.append(sh);
        sh.animate([{ opacity: 0, transform: `translateX(${page > before ? '30%' : '-30%'})` }, { opacity: 1, offset: 0.4 }, { opacity: 0, transform: `translateX(${page > before ? '-60%' : '60%'})` }], { duration: 460, easing: 'ease-out' }).finished.then(() => sh.remove(), () => sh.remove());
      }
      viewport.scrollLeft = 0;
      container.style.transform = `translateX(${x}px)`;
      const all = marks();
      const ticks = all.filter(n => n.dataset.role === 'heading' || n.closest('[data-mark]')?.querySelector('[data-seg]') === n).map(n => ({ label: n.textContent || '', page: pageOf(n) }));
      const active = all.find(n => pageOf(n) === page) ?? all.filter(n => pageOf(n) < page).at(-1);
      const fragment = material.fragments.find(f => f.seg === Number(active?.dataset.seg));
      const chapter = all.filter(n => n.dataset.role === 'heading' && pageOf(n) <= page).at(-1)?.textContent || '';
      update({ page, pages, at: fragment?.page ? 'p. ' + fragment.page : '', chapter, ticks });
      if (active) { active.dispatchEvent(new Event('paper-position', { bubbles: true })); }
      rememberProgress(path, material.id, pages > 1 ? page / (pages - 1) : 1);
    }
    turnTo.current = turn;
    const lay = () => {
      const w = viewport.clientWidth, spread = w > 980, gap = spread ? 72 : 0;
      if (!w || !viewport.clientHeight) { return; }
      const colW = spread ? (w - gap) / 2 : w;
      container.style.columnWidth = `${colW}px`;
      container.style.columnGap = `${spread ? gap : 80}px`;
      container.style.height = `${viewport.clientHeight}px`;
      step = spread ? (colW + gap) * 2 : w + 80;
      pages = Math.max(1, Math.ceil((container.scrollWidth + (spread ? gap : 80)) / step));
      el.dataset.spread = spread ? '1' : '';
      turn(page, false);
    };
    lay();
    const initial = marks().find(n => Number(n.dataset.seg) === target);
    if (initial) { turn(pageOf(initial), false); }
    const resize = new ResizeObserver(lay);
    resize.observe(viewport);
    const content = new MutationObserver(lay);
    content.observe(container, { childList: true, subtree: true, characterData: true });
    const jump = (e: Event) => { if (e.target instanceof HTMLElement) { turn(pageOf(e.target)); } };
    const pointer = (e: PointerEvent) => {
      const near = e.clientY - el.getBoundingClientRect().top < 72;
      el.toggleAttribute('data-reading', false);
      clearTimeout(timer);
      if (!near && !reduced) { timer = window.setTimeout(() => el.toggleAttribute('data-reading', true), 2200); }
    };
    const key = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || (e.target as Element).closest('input,textarea,[contenteditable],[role=dialog]')) { return; }
      if (['ArrowRight','PageDown','ArrowLeft','PageUp'].includes(e.key)) {
        e.preventDefault();
        turn(page + (e.key === 'ArrowRight' || e.key === 'PageDown' ? 1 : -1));
      }
    };
    el.addEventListener('pointermove', pointer);
    container.addEventListener('paper-jump', jump);
    document.addEventListener('keydown', key);
    return () => {
      clearTimeout(timer);
      resize.disconnect(); content.disconnect();
      el.removeAttribute('data-reading');
      el.removeEventListener('pointermove', pointer);
      container.removeEventListener('paper-jump', jump);
      document.removeEventListener('keydown', key);
    };
  }, [material, target, reduced, book, size, font, path]);

  const f = pos.pages > 1 ? pos.page / (pos.pages - 1) : 1;
  const pct = Math.round(f * 100);
  const back = () => { if (ui.getState().docHistory.length) { ui.getState().goBack(); } else { ui.getState().closeDoc(); } };
  const title = <header className="rdr-head">
    <p className="rdr-kicker">{KIND_LABEL[material.kind]} · {material.folder_name}<span className="rdr-read tnum">{pct}% read</span></p>
    <h1 className="rdr-title">{material.title}</h1>
    <p className="rdr-by">{material.origin?.file_name || material.origin?.url}</p>
  </header>;
  const details = <>
    <button className="btn line sm" onClick={() => prefs.getState().set({ readerView: book ? 'paper' : 'book' })}>{book ? 'Article' : 'Book'}</button>
    {info}<div className="paper-actions">{actions}</div>{cited}</>;
  const infoButton = <button className="r50-ib rdr-tb" ref={about} aria-label="About this material" aria-expanded={showInfo} onClick={() => setInfo(!showInfo)}>
    <PaperIcon name={book ? 'info' : 'panel-right'} /></button>;
  const changeZoom = (by: number) => prefs.getState().set({ readerZoom: Math.max(50, Math.min(200, zoom + by)) });
  return <div className={book ? 'pg rdr-pg r50 r50--book' : 'pg rdr-pg r50 r50--paper'}>
    <div className={book ? 'rdr r50b' : 'rdr r50p'} data-font={font} ref={root}
      data-side={book && side ? '' : undefined} data-noside={!book && !side ? '' : undefined}
      data-noctx={!book && !showInfo ? '' : undefined} data-tool={tool} data-colour={colour}
      style={{ '--rdr-size': (book ? size : size - 2.5) + 'px', '--r50-zoom': zoom/100 } as CSSProperties}>
      <ReaderTools material={material} annotations={annotations} body={body} paper={{ book, side, setSide,
        back, chapter: pos.chapter, tools: book ? <><TextSettings original={material.origin?.display_format === 'document'} />{infoButton}</> : <>
          <span className="r50p__sep" /><div className="r50p__zoom">
            <button className="r50-ib" aria-label="Zoom out" onClick={() => changeZoom(-10)}><PaperIcon name="minus" /></button>
            <b className="tnum">{zoom}%</b><button className="r50-ib" aria-label="Zoom in" onClick={() => changeZoom(10)}><PaperIcon name="plus" /></button>
          </div><div className="seg r50p__tools" role="radiogroup" aria-label="Tool">
            {[['select','Select','mouse-pointer-2'],['hl','Highlight','highlighter'],['ul','Underline','underline'],['note','Note','sticky-note']].map(([id,label,icon]) =>
              <button key={id} role="radio" aria-checked={tool === id} aria-label={label} onClick={() => setTool(id!)}><PaperIcon name={icon!} /></button>)}
          </div>
          <button className="r50p__col" ref={colourRef} aria-label="Colour" onClick={() => pick(!picking)}><i data-c={colour} /><PaperIcon name="chevron-down" /></button>
          <Popover label="Colour" open={picking} onClose={() => pick(false)} anchorRef={colourRef}>
            {['blue','green','violet','rose','grey'].map(c => <button key={c} className="r50-dot" data-c={c} aria-label={c} onClick={() => { setColour(c); pick(false); }} />)}
          </Popover><span className="sp" />
        </>, end: <>
          <ReaderNote material={material} />
          <button className="btn fill sm" onClick={ask}>Ask</button>
          {!book && infoButton}
        </> }} />
      {book && <Popover label="About this material" anchorRef={about} open={showInfo} onClose={() => setInfo(false)} width={360}>
        <div className="paper-info">{details}</div></Popover>}
      {book ? <>
        <main className="r50b__stage">
          <button className="r50b__turn r50b__turn--prev" aria-label="Previous page" onClick={() => turnTo.current(pos.page-1)} />
          <div className="r50b__view" ref={vw}><div className="r50b__cols" ref={cols}>
            {title}{children}<div className="rdr-end">{cited}</div>
          </div></div>
          <button className="r50b__turn r50b__turn--next" aria-label="Next page" onClick={() => turnTo.current(pos.page+1)} />
        </main>
        <footer className="r50b__foot"><span className="r50b__at tnum">{pos.at}</span>
          <div className="r50b__bar" role="slider" aria-label="Position in the book" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct} tabIndex={0}
            onPointerDown={e => { if ((e.target as Element).closest('.r50b__tick')) { return; }
              const b = e.currentTarget.getBoundingClientRect();
              turnTo.current(Math.round(((e.clientX-b.left)/b.width)*(pos.pages-1)));
            }}>
            <span className="r50b__track"><i className="r50b__fill" style={{ transform: `scaleX(${f})` }} /></span>
            <span className="r50b__ticks">{pos.ticks.map((t,i) => <button key={i} className="r50b__tick" aria-label={t.label}
              style={{ left: t.page/Math.max(1,pos.pages-1)*100+'%' }} onClick={() => turnTo.current(t.page)} />)}</span>
            <i className="r50b__knob" style={{ left: f*100+'%' }} />
          </div><span className="r50b__pct tnum">{pct}% · page {pos.page+1} of {pos.pages}</span>
        </footer>
      </> : <>
        <main className="r50p__view"><div className="r50p__pages">{children}</div></main>
        <aside className="r50p__ctx" aria-label="Info">{showInfo && details}</aside>
      </>}
    </div>
  </div>;
}
