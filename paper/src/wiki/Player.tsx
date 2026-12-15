import { elementOf } from './data';
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { PointerEvent } from 'react';
import { api, get, Icon, Popover, report, send, toast, useData } from '../core';
import { openSource } from '../materials/actions';
import type { KbClip, KbClipMoment, KbFragment, KbMaterial, KbPlayback } from '../types';
import { PointMenu } from './Annotations';
import { clamp, ClipCards, percent, useClips } from './Clips';
import type { Clips } from './Clips';
import { materialPath, time } from './data';
import { MediaShell } from './MediaShell';
import { ask } from './Reader';
import type { ViewerProps } from './Reader';
import { chapterAt, RATES, titleOf } from './r053.js';
import { connectPlayer, playerLink, startURL } from './embed';
import type { PlaybackUpdate } from './embed';

type Moment = KbClip & { target: KbClipMoment };
const isMoment = (clip: KbClip): clip is Moment => clip.target.kind === 'moment';
type Range = { start: number; end: number };
type Selection = Range & { text: string; rect: DOMRect };
// Calling pause before Chromium has started playback cancels play() intentionally.
function playbackError(error: unknown) {
  if (!(error instanceof DOMException && error.name === 'AbortError')) {report(error);}
}

function lineAt(rows: Array<KbFragment>, ms: number) {
  let a = 0, b = rows.length;
  while (a < b) {
    const mid = Math.floor((a+b)/2);
    if ((rows[mid]?.start_ms ?? 0) <= ms) {a = mid + 1;}
    else {b = mid;}
  }
  return Math.max(0, a-1);
}

const Transcript = memo(function Transcript({ m, current, seek, duration, add, following, follow, manual }: {
  m: KbMaterial; current: number; seek: (ms: number, play: boolean) => void; duration: number; add: Clips['add'];
  following:boolean; follow:(value:boolean)=>void; manual:boolean;
}) {
  const [selection, select] = useState<Selection>();
  const [viewport, show] = useState(() => ({first:Math.max(0,current-40), end:current+80}));
  const head = useRef<HTMLDivElement>(null);
  const ref = useRef<HTMLOListElement>(null);
  const tail = useRef<HTMLDivElement>(null);
  const rows = m.fragments;
  const {first, end} = viewport;
  const anchor = useRef<{node:Element; block:ScrollLogicalPosition}>();
  const recenter = useRef(false);
  // media52.js ui() marks the current line without rebuilding the transcript.
  const rowNodes = useMemo(() => rows.slice(first,end).map((f,i) => <li key={f.id} data-i={first+i}>
    <button type="button" className="m52t__t tnum" onClick={() => seek(f.start_ms ?? 0,true)}>{time(f.start_ms ?? 0)}</button>
    <span className="m52t__x">{f.text}</span></li>), [rows, first, end, seek]);
  useLayoutEffect(() => {
    const el = ref.current?.children[current-first];
    el?.setAttribute('data-on','true');
    return () => {el?.removeAttribute('data-on');};
  }, [rowNodes, current, first]);
  useEffect(() => {
    const pane = ref.current?.parentElement;
    if (anchor.current?.node.isConnected) {
      anchor.current.node.scrollIntoView({block:anchor.current.block});
      anchor.current = undefined;
      return;
    }
    if (!pane || !following || (!recenter.current && pane.matches(':hover'))) {return;}
    if (current < first || current >= end) {
      const frame = requestAnimationFrame(() => show({first:Math.max(0,current-40),end:current+80}));
      return () => cancelAnimationFrame(frame);
    } else {
      if (pane.scrollHeight > pane.clientHeight) {
        ref.current?.children[current-first]?.scrollIntoView({block:'center'});
      }
      recenter.current = false;
    }
  }, [following, current, first, end]);
  useEffect(() => {
    const root = ref.current?.parentElement;
    if (!root || !head.current || !tail.current) {return;}
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (!entry.isIntersecting) {continue;}
        if (entry.target === tail.current && end < rows.length) {
          const next = Math.min(rows.length,end+80);
          const last = ref.current?.lastElementChild;
          if (last && next-first > 240) {anchor.current = {node:last, block:'end'};}
          show({first:Math.max(first,next-240), end:next});
        } else if (entry.target === head.current && first) {
          const previous = Math.max(0,first-80);
          const initial = ref.current?.firstElementChild;
          if (initial) {anchor.current = {node:initial, block:'start'};}
          show({first:previous, end:Math.min(end,previous+240)});
        }
      }
    }, {root});
    if (first) {observer.observe(head.current);}
    if (end < rows.length) {observer.observe(tail.current);}
    return () => observer.disconnect();
  }, [first, end, rows.length]);
  function selected() {
    const s = getSelection();
    if (!s || s.isCollapsed || !s.toString().trim() || !ref.current?.contains(s.anchorNode)) {return;}
    const lines = [...ref.current.querySelectorAll('li')].filter(el => s.containsNode(el,true));
    const first = Number(lines[0]?.dataset.i), last = Number(lines.at(-1)?.dataset.i);
    const start = rows[first]?.start_ms ?? 0;
    const end = rows[last]?.end_ms ?? rows[last + 1]?.start_ms ?? duration;
    if (end > start) {select({ start, end, text:s.toString().trim(), rect:s.getRangeAt(0).getBoundingClientRect() });}
  }
  return <>
    <label className="m52t__follow"><input type="checkbox" disabled={manual} checked={following} onChange={e => { recenter.current = e.currentTarget.checked; follow(e.currentTarget.checked); }} /> Follow the video</label>
    <div ref={head} style={{height:1}} />
    <ol className="m52t" ref={ref} onMouseUp={selected}>{rowNodes}</ol><div ref={tail} style={{height:1}} />
    {selection && <PointMenu rect={selection.rect} close={() => select(undefined)} label="Selection" className="m52-amw">
      <div className="m52-am"><button type="button" className="btn fill sm" onClick={() => {
        void add({target:{kind:'moment',start_ms:selection.start,end_ms:selection.end}, title:titleOf(selection.text) || 'Moment'})
          .then(ok => {if (ok) {select(undefined); getSelection()?.removeAllRanges();}});
      }}><Icon name="bookmark-plus" />Save as moment</button>
        <button type="button" className="btn line sm" onClick={() => ask(m, `${selection.text} (${time(selection.start)})`)}>Ask</button>
        <span className="m52-am__t tnum">{time(selection.start)}–{time(selection.end)}</span>
      </div>
    </PointMenu>}
  </>;
});

function MomentForm({ anchor, range, update, close, title, allowed, duration, add }: {
  anchor: HTMLElement; range: Range; update: (r: Range) => void; close: () => void; title: string; allowed: boolean; duration: number; add: Clips['add'];
}) {
  const [busy, setBusy] = useState(false);
  function step(key: keyof Range, delta: number) {
    const min = key === 'start' ? 0 : Math.min(duration, range.start + 5000);
    const max = key === 'start' ? Math.max(0,range.end - 5000) : duration;
    update({ ...range, [key]:clamp(range[key] + delta, min, max) });
  }
  return <Popover anchor={anchor} side="top" align="center" className="m52-mow" label="Save a moment" onClose={close}>
    <form className="m52-mo" onSubmit={e => {
      e.preventDefault();
      const form = new FormData(e.currentTarget);
      setBusy(true);
      void add({ target:{kind:'moment', start_ms:range.start, end_ms:range.end},
        title:String(form.get('title') || '').trim() || 'Moment', note:String(form.get('note') || '').trim() || null,
        keep_still:allowed && form.has('still') })
        .then(ok => {if (ok) {close();} else {setBusy(false);}});
    }}>
      <header><b>Save a moment</b><span className="tnum m52-mo__r">{time(range.start)}–{time(range.end)}</span></header>
      <label className="m52-mo__f"><span>Title</span><input name="title" autoFocus maxLength={240} className="m52-mo__t" defaultValue={titleOf(title)} /></label>
      <div className="m52-mo__rg">
        {(['start','end'] as const).map(k => <div key={k} style={{ display:'contents' }}>
          <span>{k === 'start' ? 'Starts' : 'Ends'}</span>
          <button type="button" className="r50-ib sm" aria-label="5 s earlier" onClick={() => step(k,-5000)}><Icon name="minus" /></button>
          <b className="tnum">{time(range[k])}</b>
          <button type="button" className="r50-ib sm" aria-label="5 s later" onClick={() => step(k,5000)}><Icon name="plus" /></button>
        </div>)}
      </div>
      <label className="m52-mo__c"><input type="checkbox" name="still" defaultChecked={allowed} disabled={!allowed} />
        <span>{allowed ? <>Keep a still of this frame <small>about 60 KB</small></> : 'No still. The moment opens the file at this time.'}</span></label>
      <label className="m52-mo__f"><span>Note</span><textarea rows={2} name="note" maxLength={10_000} placeholder="Why this moment (optional)" /></label>
      <footer><button type="button" className="btn line sm" onClick={close}>Cancel</button>
        <button type="submit" className="btn fill sm" disabled={busy || range.end <= range.start}>Save moment</button></footer>
    </form>
  </Popover>;
}

// media52.js shows a 192 × 108 still over the timeline. Decode only on settled hover,
// from the already authorised local media URL, without seeking or playing the main video.
function useFramePreview(src:string|undefined) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const preview = useRef<(ms?:number)=>void>();
  useEffect(() => {
    const tile = canvas.current;
    if (!src || !tile) {return;}
    let media:HTMLVideoElement|undefined;
    let timer = 0;
    let at:number|undefined;
    const draw = () => {
      if (!media || at === undefined || media.seeking || media.readyState < 2 ||
        !media.videoWidth || !media.videoHeight || Math.abs(media.currentTime-at)>0.2) {return;}
      const context = tile.getContext('2d');
      if (!context) {return;}
      const scale = Math.min(tile.width/media.videoWidth,tile.height/media.videoHeight);
      const width = media.videoWidth*scale, height = media.videoHeight*scale;
      context.clearRect(0,0,tile.width,tile.height);
      context.drawImage(media,(tile.width-width)/2,(tile.height-height)/2,width,height);
      tile.hidden = false;
    };
    const seekPreview = () => {
      if (!media || at === undefined || !Number.isFinite(media.duration)) {return;}
      media.currentTime = Math.min(at, Math.max(0,media.duration-0.05));
    };
    preview.current = ms => {
      clearTimeout(timer);
      at = ms === undefined ? undefined : ms/1000;
      if (at === undefined) {tile.hidden = true; return;}
      timer = window.setTimeout(() => {
        if (media) {seekPreview();return;}
        media = document.createElement('video');
        media.preload = 'metadata';
        media.muted = true;
        media.onloadedmetadata = seekPreview;
        media.onloadeddata = draw;
        media.onseeked = draw;
        media.src = src;
      },80);
    };
    return () => {
      clearTimeout(timer);
      preview.current = undefined;
      if (media) {
        media.onloadedmetadata = null;
        media.onloadeddata = null;
        media.onseeked = null;
        media.removeAttribute('src'); media.load();
      }
    };
  }, [src]);
  return {canvas,preview};
}

// The time, playhead and chapter fills belong to media52.js mountVideo.ui().
// Cache the original controls once per chapter list. Only crossed chapters
// and the active one need their widths changed when the clock advances.
function bindTimeline(root: HTMLDivElement, v: {chapters:Array<[number,string]>}, duration:number) {
  const bar = root.querySelector<HTMLElement>('.m52v__bar');
  const stamp = root.querySelector('.m52v__time b');
  const title = root.querySelector('.m52v__ch');
  const head = bar?.querySelector<HTMLElement>('.m52v__head');
  if (!bar || !stamp || !title || !head) {return;}
  const fills = bar.querySelectorAll<HTMLElement>('.m52v__seg b');
  let last: number | undefined;
  let painted: number | undefined;
  let label = '';
  return (ms:number) => {
    if (ms === painted) {return;}
    painted = ms;
    const text = time(ms);
    if (text !== label) {
      label = text;
      stamp.textContent = text;
      bar.setAttribute('aria-valuetext',text);
    }
    bar.setAttribute('aria-valuenow',String(ms/1000));
    head.style.left = percent(clamp(ms/duration));
    const current = chapterAt(v,ms);
    if (current !== last) {title.textContent = v.chapters[current]?.[1] ?? '';}
    const from = last === undefined ? 0 : Math.min(last,current);
    const to = last === undefined ? fills.length-1 : Math.max(last,current);
    for (let i=from; i<=to; ++i) {
      const start = v.chapters[i]?.[0], fill = fills[i];
      if (start === undefined || !fill) {continue;}
      const end = v.chapters[i+1]?.[0] ?? duration;
      fill.style.width = percent(clamp((ms-start)/Math.max(1,end-start)));
    }
    last = current;
  };
}

export default function Player({ material:m, at, seg, back, progress, autoplay }: ViewerProps) {
  const path = materialPath(m.id);
  const playback = useData('reader:playback:' + m.id, () => get<KbPlayback>(path + '/playback'));
  const manifest = playback.data;
  const clips = useClips(m.id);
  const moments = useMemo(() => clips.rows.filter(isMoment)
    .sort((a,b) => a.target.start_ms - b.target.start_ms), [clips.rows]);
  const [tab, select] = useState('tr');
  const [following, follow] = useState(true);
  const [side, setSide] = useState(true);
  const [playing, setPlaying] = useState(false);
  const [failed, setFailed] = useState<string>();
  const [captions, setCaptions] = useState(true);
  const [fill, setFill] = useState(false);
  const [speed, setSpeed] = useState(1);
  const [rates, setRates] = useState<HTMLElement>();
  const [mediaLength, setLength] = useState(0);
  const clock = useRef(0);
  const timeline = useRef<(ms:number)=>void>();
  const [current, setCurrent] = useState(0);
  const cue = useRef(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const tip = useRef<HTMLDivElement>(null);
  const [draft, setDraft] = useState<Range>();
  const [queue, setQueue] = useState<{items:Array<Moment>; index:number}>();
  const [embedded, setEmbedded] = useState<string>();
  const [connection, setConnection] = useState<'loading'|'ready'|'manual'>('loading');
  const iframe = useRef<HTMLIFrameElement>(null);
  const controls = useRef<ReturnType<typeof connectPlayer>>();
  const remoteTime = useRef(0);
  const awaitingSeek = useRef<{ms:number; until:number}>();
  const receive = useRef<(update:PlaybackUpdate)=>void>();
  const video = useRef<HTMLVideoElement>(null);
  const [head, setHead] = useState<HTMLElement | null>(null);
  const resume = useRef(false);
  const scrubbing = useRef(false);
  const resumeScrub = useRef(false);
  const end = useRef<number>();
  const timed = m.fragments.at(-1);
  const duration = Math.max(1,mediaLength || manifest?.duration_ms || timed?.end_ms || (timed?.start_ms ?? 0)+1000);
  const line = m.fragments[current]?.text ?? '';
  const src = manifest?.kind === 'file' && manifest.url?.startsWith(`skaz-media://library/${m.id}?`) ? manifest.url : undefined;
  const {canvas,preview} = useFramePreview(m.kind === 'video' ? src : undefined);
  const link = useMemo(() => manifest?.kind === 'embed' ? playerLink(manifest.url) : undefined, [manifest]);
  const embed = !!link;
  const manual = link?.provider === 'vk' || connection === 'manual';
  const connected = embed && !!embedded && connection === 'ready';
  const unavailable = (!src && !embed) || (failed !== undefined && failed === src);
  const active = playing;
  const setClock = useCallback((ms:number, force = true) => {
    clock.current = ms;
    if (force || !rootRef.current?.classList.contains('is-idle')) {timeline.current?.(ms);}
    const next = lineAt(m.fragments,ms);
    if (next !== cue.current) {
      cue.current = next;
      setCurrent(next);
    }
  }, [m.fragments]);
  const syncClock = useCallback(() => {
    if (video.current && !scrubbing.current) {setClock(Math.round(video.current.currentTime * 1000));}
    else if (iframe.current && !scrubbing.current) {setClock(remoteTime.current);}
  }, [setClock]);
  const readClock = useCallback(() => {
    if (scrubbing.current) {return clock.current;}
    if (video.current) {return Math.round(video.current.currentTime * 1000);}
    return iframe.current ? remoteTime.current : clock.current;
  }, []);
  // media52.js mountVideo: start the same one-shot timer on play and frame movement.
  // The timer owns only the CSS class. Pointer movement over a playing video costs no React render.
  useEffect(() => {
    const root = rootRef.current;
    const frame = root?.querySelector<HTMLElement>('.m52v__frame');
    if (!active || unavailable || rates || draft || !root || !frame) {return;}
    let idleT = 0;
    const idle = () => {
      if (root.classList.contains('is-idle')) {
        root.classList.remove('is-idle');
        syncClock();
      }
      clearTimeout(idleT);
      idleT = window.setTimeout(() => {
        if (!video.current?.paused && !scrubbing.current && !document.querySelector('.pop,.scrim') &&
          !frame.querySelector('.m52v__ctl :focus-visible')) {root.classList.add('is-idle');}
      }, 2600);
    };
    const events = ['pointermove', 'pointerdown', 'focusin', 'focusout', 'keydown'];
    for (const event of events) {frame.addEventListener(event, idle);}
    idle();
    return () => {
      clearTimeout(idleT);
      for (const event of events) {frame.removeEventListener(event, idle);}
      root.classList.remove('is-idle');
    };
  }, [active, unavailable, rates, draft, syncClock]);
  const chapters = useMemo(() => {
    const entries = (manifest?.chapters ?? []).map(c => [c.start_ms,c.title] as [number,string]);
    if (entries[0]?.[0] !== 0) {entries.unshift([0,'']);}
    return {chapters:entries};
  }, [manifest]);
  const segments = useMemo(() => chapters.chapters.map(([t,title],i) => {
    const next = chapters.chapters[i+1]?.[0] ?? duration;
    return <span key={t} className="m52v__seg" title={title} style={{flex:Math.max(1,next-t)}}><b /></span>;
  }), [chapters, duration]);
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) {return;}
    timeline.current = bindTimeline(root,chapters,duration);
    setClock(clock.current);
    return () => {timeline.current = undefined;};
  }, [chapters, duration, setClock]);
  const seek = useCallback((ms: number, start = false) => {
    if (!Number.isFinite(ms)) {return;}
    const seconds = video.current?.duration;
    const length = seconds && Number.isFinite(seconds) ? Math.round(seconds*1000) : duration;
    const value = clamp(Math.round(ms),0,length);
    setClock(value); end.current = undefined; setQueue(undefined);
    if (video.current) {
      video.current.currentTime = value/1000;
      if (start) {void video.current.play().catch(playbackError);}
    } else if (link) {
      remoteTime.current = value;
      if (connected) {
        awaitingSeek.current = {ms:value,until:performance.now()+3000};
        controls.current?.seek(value);
        if (start) {controls.current?.play(true);}
      } else if (start || embedded) {
        setEmbedded(startURL(link,value));
      }
    }
  }, [duration,link,connected,embedded,setClock]);
  const starting = useMemo(() => at ?? (seg ? m.fragments.find(f => f.id === seg || String(f.seg) === seg)?.start_ms : undefined) ?? 0,
    [at, seg, m.fragments]);
  const previous = useRef<number>();
  const positionOnOpen = useCallback(() => {
    const media = video.current;
    if ((!link && !media?.readyState) || !Number.isFinite(starting) || starting === previous.current) {return;}
    // Only the explicit inbox.js nb-play action can start a local recording.
    // Consume it before play() so a pause, metadata refresh or rerender cannot restart it.
    const first = previous.current === undefined;
    previous.current = starting;
    const start = first && autoplay === true && at !== undefined && at >= 0 && !!media;
    if (first && media && starting === 0) {
      if (start) {void media.play().catch(playbackError);}
      return;
    }
    seek(starting,start);
  }, [link, starting, autoplay, at, seek]);
  useEffect(() => {
    if (starting === previous.current || !Number.isFinite(starting)) {return;}
    const frame = requestAnimationFrame(() => {
      // A moved file still has a readable transcript. Leave the initial
      // playback request pending until the user locates the original file.
      if (unavailable) {setClock(clamp(starting,0,duration));}
      else {positionOnOpen();}
    });
    return () => cancelAnimationFrame(frame);
  }, [starting, positionOnOpen, unavailable, setClock, duration]);
  const pause = useCallback(() => {
    video.current?.pause();
    if (connected) {controls.current?.play(false);}
  }, [connected]);
  const play = useCallback(() => {
    if (video.current) {void video.current.play().catch(playbackError);}
    else if (connected) {controls.current?.play(true);}
    else if (link) {
      remoteTime.current = readClock();
      setEmbedded(startURL(link,remoteTime.current));
    }
  }, [connected,link,readClock]);
  const toggle = useCallback(() => {
    if (embedded && !connected) {
      setEmbedded(undefined); setConnection('loading'); setPlaying(false); setQueue(undefined);
      end.current = undefined; awaitingSeek.current = undefined;
    } else if (video.current ? video.current.paused : !playing) {play();}
    else {pause();}
  }, [embedded,connected,playing,play,pause]);
  const stop = useCallback(() => { end.current = undefined; setQueue(undefined); pause(); }, [pause]);
  const playRange = useCallback((items: Array<Moment>, index = 0, replay = false) => {
    const clip = items[index];
    if (!clip) { stop(); return; }
    seek(clip.target.start_ms,true);
    if (!manual) {end.current = clip.target.end_ms;}
    if (replay) {setQueue({items,index});}
  }, [seek,manual,stop]);
  function tick(ms:number) {
    if (scrubbing.current) {return;}
    if (typeof end.current === 'number' && ms >= end.current) {
      if (queue) {playRange(queue.items,queue.index+1,true);}
      else {stop();}
      return;
    }
    // Keep transcript and captions live. Skip invisible slider, time and chapter repaints.
    setClock(ms,false);
    progress(ms*100/duration);
  }
  // Keep the frame listener and handshake stable when transcript or queue state changes.
  useLayoutEffect(() => {
    receive.current = update => {
      if (update.error === 'rate') {toast('The source did not accept this speed.'); return;}
      if (update.error === 'player') {
        setConnection('manual'); setPlaying(false); setQueue(undefined); end.current = undefined;
        return;
      }
      if (update.ready) {setConnection('ready');}
      if (update.duration !== undefined) {setLength(update.duration);}
      if (update.rate !== undefined) {setSpeed(update.rate);}
      if (update.playing !== undefined) {setPlaying(update.playing);}
      if (scrubbing.current) {return;}
      if (update.ended && !awaitingSeek.current) {
        if (queue) {playRange(queue.items,queue.index+1,true);}
        else {end.current = undefined; syncClock();}
        return;
      }
      if (update.ms !== undefined) {
        const pending = awaitingSeek.current;
        // A provider can still deliver a sample from the previous moment after a seek.
        if (pending && performance.now()<pending.until && Math.abs(update.ms-pending.ms)>3000) {return;}
        awaitingSeek.current = undefined;
        const ms = Math.min(update.duration ?? (mediaLength || duration),update.ms);
        remoteTime.current = ms;
        tick(ms);
        if (update.playing === false) {syncClock();}
      } else if (update.playing === false) {syncClock();}
    };
  });
  useLayoutEffect(() => {
    const frame = iframe.current;
    if (!link || !embedded || !frame || manual) {return;}
    const bridge = connectPlayer(link,()=>frame.contentWindow);
    controls.current = bridge;
    let handshake = 0;
    let ready = false;
    const timeout = window.setTimeout(() => receive.current?.({error:'player'}),12_000);
    const listen = () => {
      if (ready) {return;}
      bridge.listen();
      if (link.provider === 'youtube') {
        clearInterval(handshake);
        handshake = window.setInterval(() => bridge.listen(),250);
      }
    };
    const message = (event:MessageEvent<unknown>) => {
      const update = bridge.receive(event);
      if (!update) {return;}
      if (update.ready) {ready = true; clearInterval(handshake);clearTimeout(timeout);}
      receive.current?.(update);
    };
    frame.addEventListener('load',listen);
    window.addEventListener('message',message);
    return () => {
      window.removeEventListener('message',message);
      frame.removeEventListener('load',listen);
      clearInterval(handshake); clearTimeout(timeout);
      controls.current = undefined;
    };
  }, [link,embedded,manual]);
  const moment = useCallback(() => {
    if (draft || (embedded && !connected)) {return;}
    resume.current = playing;
    pause();
    const start = Math.max(0,Math.round(readClock()/1000)*1000 - 5000);
    setDraft({start, end:Math.min(duration,start+30_000)});
  }, [draft, playing, readClock, duration, pause, connected, embedded]);
  function closeDraft() {
    setDraft(undefined);
    if (resume.current) {play();}
    resume.current = false;
  }
  async function relocate() {
    try {
      const replacement = await api.chooseMovedFile(m.id);
      if (replacement) { await send('PUT',path + '/file',{path:replacement}); playback.reload(); }
    } catch (error) { report(error); }
  }
  const pointer = (e: PointerEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    return clamp((e.clientX-rect.x)/rect.width) * duration;
  };
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || document.querySelector('.scrim,.pop') ||
        elementOf(e.target)?.closest('input,textarea,select,[contenteditable]')) {return;}
      const k = e.key.toLowerCase();
      if (k === ' ' || k === 'k') {toggle();}
      else if (k === 'arrowleft' || k === 'j') {seek(readClock()-10_000);}
      else if (k === 'arrowright' || k === 'l') {seek(readClock()+10_000);}
      else if (k === 'm') {moment();}
      else if (k === 'c') {setCaptions(!captions);}
      else if (k === 'f') {setFill(!fill);}
      else if (k === 'escape' && fill) {setFill(false);}
      else {return;}
      e.preventDefault();
    };
    document.addEventListener('keydown',key);
    return () => document.removeEventListener('keydown',key);
  }, [readClock, seek, toggle, moment, captions, fill]);
  const selectedMoment = queue?.items[queue.index];
  const activeLine = tab === 'tr' ? current : 0;
  const pane = useMemo(() => tab === 'tr' ? <Transcript m={m} current={activeLine} duration={duration} seek={seek}
    following={following && !manual} follow={follow} manual={manual} add={clips.add} /> : tab === 'mo' ? <>
    <button type="button" className="btn line sm m52-replay" disabled={!moments.length || unavailable || manual}
      onClick={() => playRange(moments,0,true)}><Icon name="repeat" />Replay moments</button>
    <ClipCards clips={clips} show={clip => { if (isMoment(clip)) {playRange([clip]);} }}
      empty="Press M while it plays, or select lines in the transcript." />
  </> : <ol className="r50-toc">{manifest?.chapters.map(c => <li key={c.start_ms}><button type="button" onClick={() => seek(c.start_ms,true)}>
    <span className="t">{c.title}</span><span className="m tnum">{time(c.start_ms)}</span></button></li>)}</ol>,
    [tab, m, activeLine, duration, seek, clips, moments, unavailable, manual, following, manifest, playRange]);
  const pins = useMemo(() => moments.map(c => <i key={c.id} title={c.title} style={{left:percent(c.target.start_ms/duration),
    width:percent((c.target.end_ms-c.target.start_ms)/duration)}} />), [moments,duration]);
  const tools = <><span className="r50p__sep" /><span className="m52__src"><Icon name={embed ? 'link-2' : 'hard-drive'} />
    {m.origin?.file_name || m.origin?.url || m.folder_name}</span></>;
  return <MediaShell rootRef={rootRef} kind="video" material={m} back={back} tools={tools} side={side} setSide={setSide} tabs={[['tr','Transcript'],['mo','Moments',moments.length],['ch','Chapters']]}
    tab={tab} select={select} pane={pane} playing={active} fill={fill}>
    <main className="m52__stage m52v" data-gone={unavailable}>
      <div className="m52v__frame">
        {unavailable ? <div className="m52v__gone">
          <b>{manifest?.file_state === 'moved' ? (m.origin?.file_name || 'The file') + ' isn’t where it was' : playback.loading ? 'Loading…' : 'Playback unavailable'}</b>
          <p>{playback.error?.message || 'The transcript and your moments are still here.'}</p>
          <div>{manifest?.file_state === 'moved' && <button type="button" className="btn fill sm" onClick={() => void relocate()}>Find the file…</button>}
            <button type="button" className="btn line sm" onClick={() => {setSide(true); select('tr');}}>Read the transcript</button></div>
        </div> : <>
          {src ? <video className="m52v__cv" src={src} ref={video} preload="metadata" playsInline aria-label={m.title}
            onLoadedMetadata={e => {
              const el = e.currentTarget;
              if (Number.isFinite(el.duration)) {setLength(Math.round(el.duration*1000));}
              el.playbackRate = speed;
              positionOnOpen();
            }}
            onPlay={() => setPlaying(true)} onPause={() => {syncClock(); setPlaying(false);}}
            onTimeUpdate={e => tick(Math.round(e.currentTarget.currentTime*1000))} onClick={toggle}
            onEnded={() => { if (queue && queue.index+1 < queue.items.length) {playRange(queue.items,queue.index+1,true);} else {stop();} }}
            onError={() => {setFailed(src); toast('Couldn’t play this file.', 'error');}} />
            : embedded && <iframe ref={iframe} className="m52v__cv" title={m.title} src={embedded}
              style={manual ? {height:'calc(100% - 84px)'} : undefined}
              allow="autoplay; fullscreen" sandbox="allow-scripts allow-same-origin allow-presentation" />}
          {(!embedded || connected) && <p className="m52v__cc" aria-live="off">{captions && line}</p>}
          {selectedMoment && queue && <div className="m52v__q"><Icon name="repeat" /><span>Moment {queue.index+1} of {queue.items.length} · <b>{selectedMoment.title}</b></span>
            <button type="button" disabled={queue.index+1 >= queue.items.length} onClick={() => playRange(queue.items,queue.index+1,true)}>Next</button><button type="button" onClick={stop}>Stop</button></div>}
          {!active && !embedded && <button type="button" className="m52v__big" aria-label="Play" onClick={toggle}><Icon name="play" /></button>}
        </>}
        <div className="m52v__ctl">
          <div className="m52v__bar" role="slider" aria-label="Time" aria-valuemin={0} aria-valuemax={duration/1000} aria-valuenow={0}
            aria-valuetext={time(0)} tabIndex={0} onPointerDown={e => {
              if (unavailable || e.button !== 0) {return;}
              e.currentTarget.setPointerCapture(e.pointerId);
              scrubbing.current = true;
              resumeScrub.current = playing;
              pause();
              setClock(Math.round(pointer(e)));
            }}
            onPointerMove={e => {
              const t = pointer(e);
              preview.current?.(t);
              // media52.js updates only the preview on ordinary timeline hover.
              const el = tip.current;
              if (el) {
                el.hidden = false;
                el.style.left = `clamp(100px, ${percent(t/duration)}, 100% - 100px)`;
                const stamp = el.querySelector('b'), chapter = el.querySelector('span');
                const label = time(t), title = chapters.chapters[chapterAt(chapters,t)]?.[1] ?? '';
                if (stamp && stamp.textContent !== label) {stamp.textContent = label;}
                if (chapter && chapter.textContent !== title) {chapter.textContent = title;}
              }
              if (scrubbing.current) {setClock(Math.round(t));}
            }}
            onPointerCancel={() => {
              if (!scrubbing.current) {return;}
              scrubbing.current = false;
              preview.current?.();
              if (tip.current) {tip.current.hidden = true;}
              syncClock();
              if (resumeScrub.current) {play();}
            }}
            onPointerUp={e => {
              if (!scrubbing.current) {return;}
              scrubbing.current = false;
              seek(pointer(e),resumeScrub.current);
            }} onPointerLeave={() => {if (tip.current && !scrubbing.current) {tip.current.hidden = true; preview.current?.();}}}
            onKeyDown={e => { if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
              e.preventDefault(); e.stopPropagation(); seek(readClock() + (e.key === 'ArrowRight' ? 5000 : -5000));
            }}}>
            <div className="m52v__segs">{segments}</div>
            <div className="m52v__pins">{pins}
              {draft && <i className="is-draft" style={{left:percent(draft.start/duration), width:percent((draft.end-draft.start)/duration)}} />}</div>
            <i ref={setHead} className="m52v__head" />
            <div ref={tip} className="m52v__tip" hidden><canvas ref={canvas} width="192" height="108" hidden /><b className="tnum" /><span /></div>
          </div>
          <div className="m52v__row">
            <button type="button" className="m52v__b" aria-label={embedded && !connected ? 'Close video' : active ? 'Pause' : 'Play'} onClick={toggle}>
              <Icon name={embedded && !connected ? 'x' : active ? 'pause' : 'play'} /></button>
            <button type="button" className="m52v__b" aria-label="Back 10 seconds" onClick={() => seek(readClock()-10_000)}><Icon name="rotate-ccw" /></button>
            <button type="button" className="m52v__b" aria-label="Forward 10 seconds" onClick={() => seek(readClock()+10_000)}><Icon name="rotate-cw" /></button>
            <span className="m52v__time tnum"><b /> / {time(duration)}</span>
            <span className="m52v__ch" /><span className="sp" />
            <button type="button" className="m52v__b m52v__rate tnum" aria-label="Speed" disabled={embed && (!connected || link.provider === 'rutube')} onClick={e => setRates(rates ? undefined : e.currentTarget)}>{speed}×</button>
            <button type="button" className="m52v__b" aria-pressed={captions} disabled={!!embedded && !connected} aria-label="Captions" onClick={() => setCaptions(!captions)}><Icon name="captions" /></button>
            <button type="button" className="m52v__b m52v__mo" aria-label="Save a moment" disabled={!!embedded && !connected} onClick={moment}><Icon name="bookmark-plus" /><span>Moment</span></button>
            <button type="button" className="m52v__b" aria-pressed={fill} aria-label="Fill the window" onClick={() => setFill(!fill)}><Icon name={fill ? 'shrink' : 'expand'} /></button>
          </div>
        </div>
      </div>
      <p className="m52v__keep">{manual ? 'Use the source player. Transcript timing is manual.' : embed ? 'The video plays from its source.' : 'The transcript and your moments stay in SKAZ.'}
        {src && <> <button type="button" className="lnk" onClick={() => openSource(m)}>Show in folder</button></>}</p>
    </main>
    {rates && <Popover className="r50-colw" side="top" anchor={rates} onClose={() => setRates(undefined)}>
      <div className="r50-cols m52-rates" role="radiogroup" aria-label="Speed">
        {RATES.map(r => <button type="button" key={r} role="radio" aria-checked={speed === r} onClick={() => {
          if (video.current) {video.current.playbackRate = r; setSpeed(r);}
          else if (connected) {controls.current?.rate(r);}
          setRates(undefined);
        }}><span className="tnum">{r}×</span>{r === 1 && <small>Normal</small>}</button>)}
      </div>
    </Popover>}
    {draft && head && <MomentForm anchor={head} range={draft} update={setDraft} close={closeDraft}
      title={line || m.title} allowed={manifest?.stills === 'allowed'} duration={duration} add={clips.add} />}
  </MediaShell>;
}
