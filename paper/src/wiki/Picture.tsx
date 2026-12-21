import { AnimalLoader } from '../shared/AnimalLoader';
import { elementOf } from './data';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import { get, Icon, useData } from '../core';
import type { KbClip, KbClipRect, KbMaterialDisplay, KbSlides, KbTextRegion, KbTextRegions } from '../types';
import { Area, ClipCards, Crop, rectStyle, useClips } from './Clips';
import { materialPath } from './data';
import { SlideFigures } from './Figure';
import { OrientationControls } from './OrientationControls';
import { cssImageTransform, photoTransformKey, setImageTransform, slideTransformKey, useImageTransform } from './imageTransform';
import { MediaShell } from './MediaShell';
import { IMAGE_TOOLS, SLIDE_TOOLS, photoFit, photoZoom } from './r053.js';
import type { ViewerProps } from './Reader';
import { storedDocument } from './ScanGap';
import { Tools } from './Tools';

import { lazy } from 'react';
const Article = lazy(() => import('./Article'));

function SlideThumb({ materialId, slideNumber, image }: { materialId: string; slideNumber: number; image: string }) {
  const { transform } = useImageTransform(slideTransformKey(materialId, slideNumber));
  return <img style={{ width:'100%', transform: cssImageTransform(transform) }} src={image} alt="" loading="lazy" />;
}

function SlideClipCrop({ materialId, slideNumber, image, rect, saved }: {
  saved?:KbClip['orientation'];
  materialId: string; slideNumber: number; image: string; rect?: KbClipRect;
}) {
  const { transform } = useImageTransform(slideTransformKey(materialId, slideNumber));
  return <Crop image={image} rect={rect} transform={saved ?? transform} />;
}

function regionText(regions: Array<KbTextRegion>, r: KbClipRect) {
  return regions.flatMap(({ rect, text, confidence }) => {
    if (typeof confidence === 'number' && confidence < .65) {return [];}
    const x = rect.x + rect.w/2, y = rect.y + rect.h/2;
    return x >= r.x && x <= r.x+r.w && y >= r.y && y <= r.y+r.h ? [text] : [];
  }).join(' ');
}
function WordLayer({ regions, highlight, enabled }: { regions: Array<KbTextRegion>; highlight?: boolean; enabled: boolean }) {
  return <>{regions.map(({ rect, text }, i) => <span key={i} style={{
    ...rectStyle(rect), position:'absolute', color:'transparent', whiteSpace:'nowrap', overflow:'hidden',
    pointerEvents:enabled ? 'auto' : 'none', userSelect:enabled ? 'text' : 'none', cursor:'text',
    background:highlight ? 'color-mix(in oklab, var(--kb-accent) 15%, transparent)' : undefined,
    outline:highlight ? '1px solid var(--kb-accent-line)' : undefined,
  }}>{text} </span>)}</>;
}

function Presentation(props: ViewerProps) {
  const m = props.material;
  const native = storedDocument(m);
  const { data, error, loading } = useData(native ? 'reader:slides:' + m.id : null, () => get<KbSlides>(materialPath(m.id) + '/slides'));
  // The backend caps the complete deck preview at 64 MiB. The reader can
  // still load individual pages and indexed passages, preserving the citation.
  if ((!native || error || (data && !data.slides.length)) && (native || m.fragments.length)) {
    return <Article {...props} />;
  }
  return <Slides {...props} slides={data?.slides ?? []} loading={loading} />;
}

function Slides({ material: m, seg, back, progress, position, slides, loading }: ViewerProps & { slides: KbSlides['slides']; loading: boolean }) {
  const [tab, select] = useState('fr');
  const [tool, set] = useState<'text' | 'area'>('text');
  const [number, choose] = useState(m.fragments.find(f => f.id === seg || String(f.seg) === seg)?.page ?? 1);
  const [focus, setFocus] = useState<KbClipRect>();
  const [slideRatio, setSlideRatio] = useState<{ n: number; ratio: number }>();
  const nav = useRef<HTMLElement>(null);
  const clips = useClips(m.id,m.version);
  const slide = slides.find(s => s.n === number) ?? slides[0];
  const orient = useImageTransform(slide ? slideTransformKey(m.id, slide.n) : undefined);
  const regions = useData(slide ? `reader:regions:${m.id}:${slide.n}` : null,
    () => get<KbTextRegions>(materialPath(m.id) + '/text-regions', { page: slide?.n, words:true }));
  const positioned = useRef(false);
  useEffect(() => {
    if (!seg && !positioned.current && typeof position === 'number' && slides.length) {
      positioned.current = true;
      choose(Math.max(1, Math.min(slides.length, Math.round(position * slides.length / 100))));
    }
  }, [position, seg, slides.length]);
  const jump = useCallback((n: number) => {
    positioned.current = true;
    if (n < 1 || n > slides.length) {return;}
    setFocus(undefined); choose(n); progress(n * 100 / slides.length);
  }, [slides.length, progress]);
  useEffect(() => {
    const fn = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || document.querySelector('.scrim,.pop') ||
        elementOf(e.target)?.closest('input,textarea,select,[contenteditable]')) {return;}
      if (e.key === 'PageDown' || e.key === 'ArrowRight') { e.preventDefault(); jump(number + 1); }
      if (e.key === 'PageUp' || e.key === 'ArrowLeft') { e.preventDefault(); jump(number - 1); }
    };
    document.addEventListener('keydown', fn);
    nav.current?.querySelector('[aria-current=true]')?.scrollIntoView({block:'nearest'});
    return () => document.removeEventListener('keydown', fn);
  }, [number, jump]);
  function show(clip: KbClip) {
    const t = clip.target;
    if ((t.kind === 'slide' || t.kind === 'area') && t.slide) {
      if (clip.orientation) {setImageTransform(slideTransformKey(m.id,t.slide),clip.orientation);}
      jump(t.slide); set('text'); if (t.kind === 'area') {setFocus(t.rect);}
    }
  }
  const tools = <>
    <span className="r50p__sep" /><span className="r50p__pg tnum m52s__pg"><b>{number}</b> / {slides.length}</span>
    <span className="r50p__sep" /><Tools tools={SLIDE_TOOLS} value={tool} set={value => { set(value); setFocus(undefined); }} />
    <button type="button" className="r50-ib" aria-label="Save this slide" disabled={!slide} onClick={() => { if (slide) {void clips.add({
      title: (slide.title || 'Slide ' + number).slice(0,240), orientation:orient.transform, target:{kind:'slide', slide: slide.n},
    });} }}><Icon name="bookmark-plus" /></button>
    <span className="r50p__sep" /><OrientationControls state={orient} disabled={!slide} tipPos="below" />
  </>;
  const pane = tab === 'fr' ? <ClipCards material={m} clips={clips} show={show} empty="Draw an area on a slide, or save the whole slide."
    thumbnail={({target:t,orientation}) => {
      if (t.kind !== 'slide' && t.kind !== 'area') {return null;}
      const slideNumber = t.slide;
      if (!slideNumber) {return null;}
      const image = slides.find(s => s.n === slideNumber)?.image;
      return image ? <SlideClipCrop saved={orientation} materialId={m.id} slideNumber={slideNumber} image={image} rect={t.kind === 'area' ? t.rect : undefined} /> : null;
    }} /> : <ol className="m52s__outline">{slides.map(s => <li key={s.n}><button type="button" onClick={() => jump(s.n)}>
      <b><span className="tnum">{s.n}</span> {s.title}</b><span>{s.text}</span></button></li>)}</ol>;
  return <MediaShell kind="slides" material={m} back={back} tools={tools} tabs={[['fr','Fragments',clips.rows.length],['tx','Text']]} tab={tab} select={select} pane={pane}>
    <nav ref={nav} className="m52s__thumbs" aria-label="Slides">{slides.map(s => <button type="button" key={s.n} className="m52s__th" aria-label={`Slide ${s.n}: ${s.title ?? ''}`}
      aria-current={slide?.n === s.n} onClick={() => jump(s.n)}>
      <span className="m52s__tn tnum">{s.n}</span><span className="m52s__mini" aria-hidden><SlideThumb materialId={m.id} slideNumber={s.n} image={s.image} /></span></button>)}</nav>
    <main className="m52__stage m52s" data-tool={tool}>
      {slide ? <><div className="m52s__wrap"><div className="m52s__stage" key={slide.n}
        data-turned={(orient.transform.rotate % 180 !== 0) || undefined}
        style={{
          '--slide-ar': String(slideRatio?.n === slide.n ? slideRatio.ratio : 16 / 9),
          transform: cssImageTransform(orient.transform),
        } as CSSProperties}>
        <img style={{ display:'block', width:'100%' }} src={slide.image} alt={slide.title ?? 'Slide ' + slide.n} draggable={false}
          onLoad={e => {
            const { naturalWidth, naturalHeight } = e.currentTarget;
            if (naturalWidth > 0 && naturalHeight > 0) {
              setSlideRatio({ n: slide.n, ratio: naturalWidth / naturalHeight });
            }
          }} />
        {tool === 'area' ? <Area material={m} clips={clips} slide={slide.n}
          rotation={orient.transform.rotate} flipX={orient.transform.flipX} flipY={orient.transform.flipY}
          text={r => regionText(regions.data?.regions ?? [],r)} /> :
          <WordLayer regions={regions.data?.regions ?? []} enabled />}
        {focus && <div className="m52-area" style={rectStyle(focus)} onClick={() => setFocus(undefined)} />}
      </div></div>
        <div style={{overflow:'auto',maxHeight:'36vh'}}><SlideFigures key={slide.n} m={m} slide={slide.n} clips={clips} orient={orient}/>
        {regions.data?.issue === 'language' && <p className="t-meta" role="status">A local recognition language is missing. Only recognized words are available.</p>}
        {!!slide.notes && <details className="m52s__notes" open><summary>Speaker notes</summary><p>{slide.notes}</p></details>}</div></>
        : loading ? <AnimalLoader size="panel" label="Loading…"/> : <p className="t-meta">No slides available.</p>}
    </main>
  </MediaShell>;
}

function Photo({ material:m, back, progress }: ViewerProps) {
  const source = useData('reader:photo:' + m.id, () => get<KbMaterialDisplay>(materialPath(m.id) + '/display'));
  const [tab, select] = useState('tx');
  const [tool, set] = useState<'hand' | 'text' | 'area'>('hand');
  const [ocr, setOcr] = useState(false);
  const [pose, move] = useState({ x:0, y:0, s:1 });
  const orient = useImageTransform(photoTransformKey(m.id));
  const angle = orient.transform.rotate;
  const viewport = useRef<HTMLDivElement>(null);
  const picture = useRef<HTMLImageElement>(null);
  const pan = useRef<{x:number;y:number}>();
  const [focus, setFocus] = useState<KbClipRect>();
  const clips = useClips(m.id,m.version);
  const url = source.data?.format === 'image' ? 'data:image/webp;base64,' + source.data.content : undefined;
  const regions = useData(url ? 'reader:ocr:' + m.id : null, () => get<KbTextRegions>(materialPath(m.id) + '/text-regions'));
  const words = regions.data?.regions ?? [];
  const fit = useCallback(() => {
    const view = viewport.current, image = picture.current;
    if (!view || !image?.naturalWidth) {return;}
    move(photoFit(view,image,angle));
  }, [angle]);
  function zoom(d: number, x?: number, y?: number) {
    const view = viewport.current;
    if (!view) {return;}
    const cx = x ?? view.clientWidth / 2, cy = y ?? view.clientHeight / 2;
    move(prev => photoZoom(prev,d,cx,cy));
  }
  useEffect(() => {
    const view = viewport.current;
    if (!view) {return;}
    const resize = new ResizeObserver(fit);
    resize.observe(view);
    const wheel = (e: WheelEvent) => {
      e.preventDefault();
      const bounds = view.getBoundingClientRect();
      zoom(-e.deltaY * .0016, (e.clientX-bounds.left)*view.clientWidth/bounds.width, (e.clientY-bounds.top)*view.clientHeight/bounds.height);
    };
    view.addEventListener('wheel',wheel,{passive:false});
    return () => { resize.disconnect(); view.removeEventListener('wheel',wheel); };
  },[fit]);
  const tools = <>
    <span className="r50p__sep" /><div className="r50p__zoom">
      <button type="button" className="r50-ib" aria-label="Zoom out" onClick={() => zoom(-.25)}><Icon name="minus" /></button>
      <b className="tnum m52i__z">{Math.round(pose.s*100)}%</b>
      <button type="button" className="r50-ib" aria-label="Zoom in" onClick={() => zoom(.25)}><Icon name="plus" /></button>
    </div>
    <button type="button" className="btn ghost sm" onClick={fit}>Fit</button>
    <OrientationControls state={orient} tipPos="below" />
    <span className="r50p__sep" /><Tools tools={IMAGE_TOOLS} value={tool} set={value => {set(value); setFocus(undefined);}} />
    <button type="button" className="r50-ib" aria-label="Show the text SKAZ found" aria-pressed={ocr} onClick={() => setOcr(!ocr)}><Icon name="scan-text" /></button>
  </>;
  const pane = tab === 'tx' ? <>
    <h3 className="r50p__h">Found in the picture</h3>
    <div className="m52i__found" style={{ whiteSpace:'pre-wrap' }}>
      {m.fragments.map(f => <p key={f.id}>{f.text}</p>)}
      {!m.fragments.length && (words.map(w => w.text).join(' ') || regions.error?.message || (regions.loading ? <span role="status"><AnimalLoader size="inline"/> Reading…</span> : 'No text found.'))}
    </div>
  </> : <ClipCards material={m} clips={clips} empty="Choose «Select an area» and draw over the picture."
    show={({target:t,orientation}) => { if (t.kind === 'area') {if (orientation) {setImageTransform(photoTransformKey(m.id),orientation);} fit(); set('hand'); setFocus(t.rect);} }}
    thumbnail={({target:t,orientation}) => url && t.kind === 'area' ? <Crop image={url} rect={t.rect} transform={orientation ?? orient.transform} /> : null} />;
  return <MediaShell kind="image" material={m} back={back} tools={tools} tab={tab} select={select} pane={pane} tabs={[['tx','Text'],['fr','Fragments',clips.rows.length]]}>
    <main className="m52__stage m52i" data-tool={tool} data-ocr={ocr}>
      <div className="m52i__view" ref={viewport} onPointerDown={e => {
        if (e.button !== 0 || tool !== 'hand') {return;}
        const scale = e.currentTarget.getBoundingClientRect().width / e.currentTarget.clientWidth;
        pan.current = { x:e.clientX / scale - pose.x, y:e.clientY / scale - pose.y };
        e.currentTarget.setPointerCapture(e.pointerId);
      }} onPointerMove={e => {
        if (!pan.current) {return;}
        const scale = e.currentTarget.getBoundingClientRect().width / e.currentTarget.clientWidth;
        move({s:pose.s,x:e.clientX / scale - pan.current.x,y:e.clientY / scale - pan.current.y});
      }} onLostPointerCapture={() => {pan.current = undefined;}}>
        {url ? <div className="m52i__img" style={{ transform:`translate(${pose.x}px,${pose.y}px) scale(${pose.s})` }}>
          <div style={{ position:'relative', transform: cssImageTransform(orient.transform) }}>
            <img src={url} ref={picture} style={{ maxWidth:'none', display:'block' }} alt={m.title} draggable={false} onLoad={() => {fit(); progress(100);}} />
            {(ocr || tool === 'text') && <WordLayer regions={words} enabled={tool === 'text'} highlight={ocr} />}
            {tool === 'area' && <Area rotation={angle} flipX={orient.transform.flipX} flipY={orient.transform.flipY} material={m} clips={clips} text={r => regionText(words,r)} />}
            {focus && <div className="m52-area" style={rectStyle(focus)} onClick={() => setFocus(undefined)} />}
          </div>
        </div> : source.loading ? <AnimalLoader size="panel" label="Loading…"/> : <p className="t-meta">{source.error?.message ?? 'Picture unavailable.'}</p>}
      </div>
      <p className="m52i__keep">{m.origin?.file_name}{words.length ? ' · the text in it was found on this computer' : ''}</p>
    </main>
  </MediaShell>;
}
export default function Picture(props: ViewerProps) {
  return props.material.kind === 'image' ? <Photo {...props} /> : <Presentation {...props} />;
}
