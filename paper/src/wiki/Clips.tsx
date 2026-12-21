import { AnimalLoader } from '../shared/AnimalLoader';
import { elementOf } from './data';
import { KIND_LABEL, areaButtons, redrawButton, textInside } from './r053.js';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { CSSProperties, PointerEvent, ReactNode } from 'react';
import { get, Icon, invalidate, Popover, report, send, toast, useData } from '../core';
import type { KbClip, KbClipCreate, KbFigure, KbClipRect, KbClips, KbMaterial, KbRetainedAnswerFrame } from '../types';
import {
  cssImageTransform,
  isDefaultTransform,
  svgCropTransform,
  transformRect,
  untransformPoint,
} from './imageTransform';
import type { ImageTransform } from './imageTransform';
import { copy, materialPath, time } from './data';
import { ask } from './Reader';

export const clamp = (n: number, min = 0, max = 1) => Math.min(max, Math.max(min, n));
export const percent = (n: number) => `${n * 100}%`;
export const rectStyle = (rect: KbClipRect): CSSProperties => ({
  left: percent(rect.x), top: percent(rect.y), width: percent(rect.w), height: percent(rect.h),
});
export function useClips(id: string, version?:string | null) {
  const path = materialPath(id) + '/clips';
  const key = 'materials:clips:' + id;
  const { data, error, loading } = useData(key, () => get<KbClips>(path));
  const pending = useRef(false);
  const add = useCallback(async (clip: KbClipCreate) => {
    if (pending.current) {return false;}
    pending.current = true;
    try {
      const saved = await send<KbClip>('POST', path, {...clip,version:clip.version ?? version});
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
  }, [path, key, version]);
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
  return useMemo(() => ({ rows: data?.clips ?? [], error, loading, add, remove }), [data, error, loading, add, remove]);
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

function askAboutClip(material:KbMaterial,clip:KbClip,figure?:KbFigure) {
  const target = clip.target;
  const orientation = clip.orientation ?? undefined;
  const text = clip.text?.slice(0,6000);
  switch (target.kind) {
    case 'moment':
      ask(material, [caption(target),text].filter(Boolean).join('\n'),target);
      break;
    case 'area':
      ask(material,text,{kind:'area',rect:target.rect,page:target.page ?? undefined,slide:target.slide ?? undefined,orientation});
      break;
    case 'slide':
      ask(material,text,{...target,orientation});
      break;
    case 'figure':
      ask(material,figure?.caption || undefined,{...target,page:figure?.page,rect:figure?.rect,orientation});
  }
}

export function ClipCards({ clips, show, thumbnail, empty, material, figures }: {
  material?:KbMaterial; figures?:Array<KbFigure>;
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
    {clips.error ? <p role="alert">{clips.error.message}</p>
      : clips.loading ? <AnimalLoader size="panel" label="Loading fragments…"/>
      : !clips.rows.length && <p className="r50-none m52-empty">{empty}</p>}
    {clips.rows.slice(0, limit).map(clip => {
      const target = clip.target;
      const kind = target.kind;
      const figure = target.kind === 'figure' ? figures?.find(f=>f.id === target.figure_id) : undefined;
      const stale = !!(material?.version && clip.version && material.version !== clip.version)
        || (kind === 'figure' && !!figures && !figure);
      return <article className="m52-fr" key={clip.id} data-k={kind}>
        <button type="button" className="m52-fr__pic" aria-label="Show it" disabled={stale} onClick={() => show(clip)}>
          {clip.still_frame_id ? <Still clip={clip} /> : (!stale ? thumbnail?.(clip) : undefined) ?? <span className="m52-fr__q">«{clip.text || clip.title}»</span>}
          {kind === 'moment' && <span className="m52-fr__play"><Icon name="play" /></span>}
        </button>
        <header><span className="k">{KIND_LABEL[kind]}</span>
          <span className="tnum">{caption(clip.target)}</span>
          {material && !stale && <button type="button" className="r50-ib sm" aria-label="Ask about fragment"
            onClick={()=>askAboutClip(material,clip,figure)}><Icon name="message-circle"/></button>}
          <button type="button" className="r50-ib sm" aria-label="Delete" onClick={() => void clips.remove(clip.id)}><Icon name="trash-2" /></button></header>
        {stale && <p className="t-meta">The source changed. The original location can no longer be confirmed.</p>}
        <b>{clip.title}</b>{clip.text && (kind !== 'moment' || clip.still_frame_id) && <p>{clip.text}</p>}{clip.note && <p className="m52-fr__n">{clip.note}</p>}
      </article>;
    })}
    <div ref={tail} />
  </div>;
}

export function Crop({ image, rect, transform }: { image: string; rect?: KbClipRect; transform?: ImageTransform }) {
  const clipId = useId();
  const [size, setSize] = useState<{ w: number; h: number }>();
  const onLoad = (e: { currentTarget: HTMLImageElement }) => {
    const { naturalWidth, naturalHeight } = e.currentTarget;
    if (naturalWidth > 0 && naturalHeight > 0) {
      setSize({ w: naturalWidth, h: naturalHeight });
    }
  };
  if (!isDefaultTransform(transform) && transform) {
    if (size && size.w > 0 && size.h > 0) {
      const layout = svgCropTransform(size.w, size.h, rect ?? { x: 0, y: 0, w: 1, h: 1 }, transform);
      return <svg className="f52-svg" viewBox={layout.viewBox} aria-hidden="true">
        <defs>
          <clipPath id={clipId}>
            <rect x={layout.crop.x} y={layout.crop.y} width={layout.crop.w} height={layout.crop.h} />
          </clipPath>
        </defs>
        <g transform={layout.groupTransform}>
          <image width={size.w} height={size.h} href={image} clipPath={`url(#${clipId})`} />
        </g>
      </svg>;
    }
    const css = cssImageTransform(transform);
    if (!rect) {return <img alt="" loading="lazy" src={image} onLoad={onLoad} style={{width:'100%', transform: css}} />;}
    return <span className="m52-crop" style={{width:'100%', aspectRatio:'1', transform: css}}>
      <img alt="" loading="lazy" src={image} onLoad={onLoad} style={{position:'absolute', maxWidth:'none', width:percent(1 / rect.w),
        height:percent(1 / rect.h), left:percent(-rect.x / rect.w), top:percent(-rect.y / rect.h)}} />
    </span>;
  }
  const ratio = size ? size.w / size.h : 1;
  if (!rect) {return <img alt="" loading="lazy" src={image} onLoad={onLoad} style={{width:'100%'}} />;}
  return <span className="m52-crop" style={{width:'100%', aspectRatio:String(rect.w / rect.h * ratio)}}>
    <img alt="" loading="lazy" src={image} onLoad={onLoad} style={{position:'absolute', maxWidth:'none', width:percent(1 / rect.w),
      height:percent(1 / rect.h), left:percent(-rect.x / rect.w), top:percent(-rect.y / rect.h)}} />
  </span>;
}

export function Area({ material, clips, page = null, slide = null, rotation = 0, flipX = false, flipY = false, space = 'local', text, redraw, onSaveText }: {
  material: KbMaterial; clips: Clips; page?: number | null; slide?: number | null; rotation?: number; flipX?: boolean; flipY?: boolean;
  space?: 'local' | 'screen';
  text?: (rect: KbClipRect) => string; redraw?: (rect: KbClipRect) => (()=>void) | undefined;
  onSaveText?: (root: HTMLElement, selection: HTMLElement) => Promise<boolean>;
}) {
  const start = useRef<[number, number]>();
  const [rect, setRect] = useState<KbClipRect>();
  const [anchor, setAnchor] = useState<HTMLElement>();
  const box = useRef<HTMLDivElement>(null);
  const clear = () => { setRect(undefined); setAnchor(undefined); };
  const inspect = rect && anchor ? redraw?.(rect) : undefined;
  const angle = ((rotation % 360) + 360) % 360;
  const activeTransform: ImageTransform = {
    rotate: angle === 90 || angle === 180 || angle === 270 ? angle : 0,
    flipX,
    flipY,
  };
  const displayRect = rect ? (space === 'screen' ? transformRect(rect, activeTransform) : rect) : undefined;
  function position(event: PointerEvent<HTMLDivElement>): [number, number] {
    const b = event.currentTarget.getBoundingClientRect();
    const x = clamp((event.clientX - b.left) / b.width), y = clamp((event.clientY - b.top) / b.height);
    return untransformPoint(x, y, activeTransform);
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
    if (await clips.add({ target: { kind: 'area', page, slide, rect }, title, orientation:activeTransform, version:material.version })) {clear();}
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
    {displayRect && <div ref={box} className={anchor ? 'm52-area is-set' : 'm52-area'} style={rectStyle(displayRect)} />}
    {rect && anchor && <Popover className="m52-amw" align="center" label="Area" anchor={anchor} onClose={clear}>
      <div className="m52-am" dangerouslySetInnerHTML={{__html: inspect ? redrawButton + areaButtons : areaButtons}} onClick={e => {
        switch (elementOf(e.target)?.closest('button')?.dataset.act) {
          case undefined: break;
          case 'f52-data': clear(); inspect?.(); break;
          case 'm52-am-save': void save(); break;
          case 'm52-am-ask': ask(material,content(),{kind:'area',page:page ?? undefined,slide:slide ?? undefined,rect,orientation:activeTransform}); break;
          case 'm52-am-copy': void copy(content()); break;
          case 'm52-am-x': clear(); break;
        }
      }} />
    </Popover>}
  </div>;
}
