import { elementOf } from './data';
import { KIND_LABEL, areaButtons, redrawButton, textInside } from './r053.js';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, PointerEvent, ReactNode } from 'react';
import { get, Icon, invalidate, Popover, report, send, toast, useData } from '../core';
import type { KbClip, KbClipCreate, KbClipRect, KbClips, KbMaterial, KbRetainedAnswerFrame } from '../types';
import { untransformPoint } from './imageTransform';
import type { QuarterTurn } from './imageTransform';
import { copy, materialPath, time } from './data';
import { ask } from './Reader';

export const clamp = (n: number, min = 0, max = 1) => Math.min(max, Math.max(min, n));
export const percent = (n: number) => `${n * 100}%`;
export const rectStyle = (rect: KbClipRect): CSSProperties => ({
  left: percent(rect.x), top: percent(rect.y), width: percent(rect.w), height: percent(rect.h),
});
export function useClips(id: string) {
  const path = materialPath(id) + '/clips';
  const key = 'materials:clips:' + id;
  const { data, error } = useData(key, () => get<KbClips>(path));
  const pending = useRef(false);
  const add = useCallback(async (clip: KbClipCreate) => {
    if (pending.current) {return false;}
    pending.current = true;
    try {
      const saved = await send<KbClip>('POST', path, clip);
      invalidate(key);
      toast(KIND_LABEL[saved.target.kind] + ' saved to this material', 'ok', {
        icon:'bookmark-plus', label:'Undo', onClick: async () => {
          await send('DELETE', path + '/' + encodeURIComponent(saved.id));
          invalidate(key);
        },
      });
      return true;
    } catch (error_) { report(error_); return false; }
    finally { pending.current = false; }
  }, [path, key]);
  const remove = useCallback(async (clip: string) => {
    const url = '/kb/paper/materials/' + encodeURIComponent(id) + '/clips/' + encodeURIComponent(clip);
    try {
      const removed = await send<KbClip>('DELETE', url);
      invalidate(key);
      toast(KIND_LABEL[removed.target.kind] + ' deleted', 'ok', {
        icon:'trash-2', label:'Undo', onClick: async () => {
          await send('POST', url + '/restore');
          invalidate(key);
        },
      });
    } catch (error_) { report(error_); }
  }, [id, key]);
  return useMemo(() => ({ rows: data?.clips ?? [], error, add, remove }), [data, error, add, remove]);
}
export type Clips = ReturnType<typeof useClips>;

function Still({ clip }: { clip: KbClip }) {
  const { data } = useData('materials:still:' + clip.id, () => get<KbRetainedAnswerFrame>(
    materialPath(clip.material_id) + '/saved-frames/' + encodeURIComponent(clip.still_frame_id ?? '')));
  return data ? <img alt="" src={`data:${data.media_type};base64,${data.data}`} style={{width: '100%'}} /> : null;
}

function caption(t: KbClip['target']) {
  switch (t.kind) {
    case 'moment': return `${time(t.start_ms)}–${time(t.end_ms)}`;
    case 'slide': return `Slide ${t.slide}`;
    case 'figure': return `p. ${t.figure_id.split('-')[1]}`;
    case 'area': return t.page ? `p. ${t.page}` : t.slide ? `Slide ${t.slide}` : '';
  }
}

export function ClipCards({ clips, show, thumbnail, empty }: {
  clips: Clips; show: (clip: KbClip) => void; thumbnail?: (clip: KbClip) => ReactNode; empty: string;
}) {
  const [limit, setLimit] = useState(30);
  const tail = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (limit >= clips.rows.length || !tail.current) {return;}
    const io = new IntersectionObserver(([entry]) => {
      if (entry?.isIntersecting) {setLimit(k => k + 30);}
    }, {rootMargin:'250px'});
    io.observe(tail.current);
    return () => io.disconnect();
  }, [limit, clips.rows.length]);
  return <div className="m52-frs">
    {clips.error ? <p role="alert">{clips.error.message}</p> : !clips.rows.length && <p className="r50-none m52-empty">{empty}</p>}
    {clips.rows.slice(0, limit).map(clip => {
      const kind = clip.target.kind;
      return <article className="m52-fr" key={clip.id} data-k={kind}>
        <button type="button" className="m52-fr__pic" aria-label="Show it" onClick={() => show(clip)}>
          {clip.still_frame_id ? <Still clip={clip} /> : thumbnail?.(clip) ?? <span className="m52-fr__q">«{clip.text || clip.title}»</span>}
          {kind === 'moment' && <span className="m52-fr__play"><Icon name="play" /></span>}
        </button>
        <header><span className="k">{KIND_LABEL[kind]}</span>
          <span className="tnum">{caption(clip.target)}</span>
          <button type="button" className="r50-ib sm" aria-label="Delete" onClick={() => void clips.remove(clip.id)}><Icon name="trash-2" /></button></header>
        <b>{clip.title}</b>{clip.text && (kind !== 'moment' || clip.still_frame_id) && <p>{clip.text}</p>}{clip.note && <p className="m52-fr__n">{clip.note}</p>}
      </article>;
    })}
    <div ref={tail} />
  </div>;
}

export function Crop({ image, rect }: { image: string; rect?: KbClipRect }) {
  const [ratio, resize] = useState(1);
  if (!rect) {return <img alt="" loading="lazy" src={image} style={{width:'100%'}} />;}
  return <span className="m52-crop" style={{width:'100%', aspectRatio:String(rect.w / rect.h * ratio)}}>
    <img alt="" loading="lazy" src={image} onLoad={e => resize(e.currentTarget.naturalWidth / e.currentTarget.naturalHeight)} style={{position:'absolute', maxWidth:'none', width:percent(1 / rect.w),
      height:percent(1 / rect.h), left:percent(-rect.x / rect.w), top:percent(-rect.y / rect.h)}} />
  </span>;
}

export function Area({ material, clips, page = null, slide = null, rotation = 0, flipX = false, flipY = false, text, redraw, onSaveText }: {
  material: KbMaterial; clips: Clips; page?: number | null; slide?: number | null; rotation?: number; flipX?: boolean; flipY?: boolean;
  text?: (rect: KbClipRect) => string; redraw?: (rect: KbClipRect) => (()=>void) | undefined;
  onSaveText?: (root: HTMLElement, selection: HTMLElement) => Promise<boolean>;
}) {
  const start = useRef<[number, number]>();
  const [rect, setRect] = useState<KbClipRect>();
  const [anchor, setAnchor] = useState<HTMLElement>();
  const box = useRef<HTMLDivElement>(null);
  const clear = () => { setRect(undefined); setAnchor(undefined); };
  const inspect = rect && anchor ? redraw?.(rect) : undefined;
  function position(event: PointerEvent<HTMLDivElement>): [number, number] {
    const b = event.currentTarget.getBoundingClientRect();
    const x = clamp((event.clientX - b.left) / b.width), y = clamp((event.clientY - b.top) / b.height);
    const rotate = (((rotation % 360) + 360) % 360) as QuarterTurn;
    return untransformPoint(x, y, { rotate, flipX, flipY });
  }
  function content() {
    if (!rect || !anchor) {return '';}
    if (text) {return text(rect);}
    const root = anchor.parentElement?.parentElement;
    return root ? textInside(root, anchor) : '';
  }
  async function save() {
    if (!rect || !anchor) {return;}
    if (onSaveText) {
      const root = anchor.parentElement?.parentElement;
      if (root && await onSaveText(root,anchor)) {clear();}
      return;
    }
    const title = content().trim().slice(0, 100) || (page ? 'Area · p. ' + page : slide ? 'Area · Slide ' + slide : material.title.slice(0, 100));
    if (await clips.add({ target: { kind: 'area', page, slide, rect }, title })) {clear();}
  }
  return <div style={{ position:'absolute', inset:0, touchAction:'none', userSelect:'none', cursor:'crosshair', zIndex:5 }}
    onPointerDown={e => {
      if (e.button !== 0 || !e.currentTarget.contains(elementOf(e.target))) {return;}
      clear(); e.preventDefault(); e.stopPropagation();
      start.current = position(e);
      e.currentTarget.setPointerCapture(e.pointerId);
    }}
    onPointerMove={e => {
      if (!start.current || !e.currentTarget.hasPointerCapture(e.pointerId)) {return;}
      const [x0, y0] = start.current, [x, y] = position(e);
      setRect({ x: Math.min(x, x0), y: Math.min(y, y0), w: Math.abs(x - x0), h: Math.abs(y - y0) });
    }}
    onPointerCancel={() => { start.current = undefined; clear(); }}
    onPointerUp={e => {
      if (!start.current) {return;}
      start.current = undefined;
      e.currentTarget.releasePointerCapture(e.pointerId);
      if (box.current && rect && box.current.offsetWidth >= 10 && box.current.offsetHeight >= 10) {setAnchor(box.current);}
      else {clear();}
    }}>
    {rect && <div ref={box} className={anchor ? 'm52-area is-set' : 'm52-area'} style={rectStyle(rect)} />}
    {rect && anchor && <Popover className="m52-amw" align="center" label="Area" anchor={anchor} onClose={clear}>
      <div className="m52-am" dangerouslySetInnerHTML={{__html: inspect ? redrawButton + areaButtons : areaButtons}} onClick={e => {
        switch (elementOf(e.target)?.closest('button')?.dataset.act) {
          case undefined: break;
          case 'f52-data': clear(); inspect?.(); break;
          case 'm52-am-save': void save(); break;
          case 'm52-am-ask': ask(material,[content(),titleForLocation(page,slide)].filter(Boolean).join(' · ')); break;
          case 'm52-am-copy': void copy(content()); break;
          case 'm52-am-x': clear(); break;
        }
      }} />
    </Popover>}
  </div>;
}
function titleForLocation(page: number | null, slide: number | null) {
  return page ? 'p. ' + page : slide ? 'Slide ' + slide : '';
}
