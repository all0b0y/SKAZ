import { AnimalLoader } from '../shared/AnimalLoader';
import { elementOf } from './data';
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { api, get, Icon, report, send, toast, useData } from '../core';
import { openSource } from '../materials/actions';
import type { KbClip, KbClipMoment, KbFragment, KbMaterial, KbPlayback } from '../types';
import { PointMenu } from './Annotations';
import { clamp, ClipCards, useClips } from './Clips';
import type { Clips } from './Clips';
import { materialPath, time } from './data';
import { MediaShell } from './MediaShell';
import { ask } from './Reader';
import type { ViewerProps } from './Reader';
import { titleOf } from './r053.js';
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
        <button type="button" className="btn line sm" onClick={() => ask(m, `${selection.text} (${time(selection.start)}–${time(selection.end)})`, {kind:'moment',start_ms:selection.start,end_ms:selection.end})}>Ask</button>
        <span className="m52-am__t tnum">{time(selection.start)}–{time(selection.end)}</span>
      </div>
    </PointMenu>}
  </>;
});

function around(ms:number, duration:number): Range {
  const start = Math.max(0,Math.round(ms/1000)*1000 - 5000);
  return {start,end:Math.min(duration,start + 30_000)};
}

function enteredTime(value:string, duration:number) {
  const match = /^(?:(\d{1,3}):([0-5]\d)|(\d{1,5})):([0-5]\d)$/.exec(value.trim());
  if (!match) {return;}
  const ms = ((Number(match[1] ?? 0)*60 + Number(match[2] ?? match[3]))*60 + Number(match[4]))*1000;
  if (ms <= duration) {return ms;}
}

function MomentForm({ range, update, close, title, allowed, duration, add, manual }: {
  range: Range; update: (r: Range) => void; close: () => void; title: string; allowed: boolean; duration: number; add: Clips['add']; manual:boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [entry, setEntry] = useState('');
  const valid = !manual || enteredTime(entry,duration) !== undefined;
  function step(key: keyof Range, delta: number) {
    const min = key === 'start' ? 0 : Math.min(duration, range.start + 5000);
    const max = key === 'start' ? Math.max(0,range.end - 5000) : duration;
    update({ ...range, [key]:clamp(range[key] + delta, min, max) });
  }
  return <form className="m52-mo" aria-label="Save a moment" onSubmit={e => {
      e.preventDefault();
      if (busy || !valid || range.end <= range.start) {return;}
      const form = new FormData(e.currentTarget);
      setBusy(true);
      void add({ target:{kind:'moment', start_ms:range.start, end_ms:range.end},
        title:String(form.get('title') || '').trim() || 'Moment', note:String(form.get('note') || '').trim() || null,
        keep_still:allowed && form.has('still') })
        .then(ok => {if (ok) {close();} else {setBusy(false);}});
    }}>
      <header><b>Save a moment</b>{valid && <span className="tnum m52-mo__r">{time(range.start)}–{time(range.end)}</span>}</header>
      {manual && <label className="m52-mo__f"><span>Current time</span><input autoFocus required name="time"
        placeholder="M:SS or H:MM:SS" value={entry} aria-invalid={!!entry && !valid} maxLength={10} onChange={e => {
          const value = e.currentTarget.value;
          setEntry(value);
          const ms = enteredTime(value,duration);
          if (ms !== undefined) {update(around(ms,duration));}
        }} /></label>}
      <label className="m52-mo__f"><span>Title</span><input name="title" autoFocus={!manual} maxLength={240} className="m52-mo__t" defaultValue={titleOf(title)} /></label>
      {valid && <div className="m52-mo__rg">
        {(['start','end'] as const).map(k => <div key={k} style={{ display:'contents' }}>
          <span>{k === 'start' ? 'Starts' : 'Ends'}</span>
          <button type="button" className="r50-ib sm" aria-label="5 s earlier" onClick={() => step(k,-5000)}><Icon name="minus" /></button>
          <b className="tnum">{time(range[k])}</b>
          <button type="button" className="r50-ib sm" aria-label="5 s later" onClick={() => step(k,5000)}><Icon name="plus" /></button>
        </div>)}
      </div>}
      <label className="m52-mo__c"><input type="checkbox" name="still" defaultChecked={allowed} disabled={!allowed} />
        <span>{allowed ? <>Keep a still of this frame <small>about 60 KB</small></> : 'No still. The moment opens the file at this time.'}</span></label>
      <label className="m52-mo__f"><span>Note</span><textarea rows={2} name="note" maxLength={10_000} placeholder="Why this moment (optional)" /></label>
      <footer><button type="button" className="btn line sm" onClick={close}>Cancel</button>
        <button type="submit" className="btn fill sm" disabled={busy || !valid || range.end <= range.start}>Save moment</button></footer>
    </form>;
}

const names = {youtube:'YouTube',vimeo:'Vimeo',rutube:'RUTUBE',vk:'VK'};

export default function Player({ material:m, at, seg, back, progress, position, autoplay }: ViewerProps) {
  const path = materialPath(m.id);
  const playback = useData('reader:playback:' + m.id, () => get<KbPlayback>(path + '/playback'));
  const manifest = playback.data;
  const clips = useClips(m.id,m.version);
  const moments = useMemo(() => clips.rows.filter(isMoment)
    .sort((a,b) => a.target.start_ms - b.target.start_ms), [clips.rows]);
  const [tab, select] = useState('tr');
  const [following, follow] = useState(true);
  const [side, setSide] = useState(true);
  const [playing, setPlaying] = useState(false);
  const [failed, setFailed] = useState<string>();
  const [mediaLength, setLength] = useState(0);
  const clock = useRef(0);
  const stamp = useRef<HTMLSpanElement>(null);
  const [current, setCurrent] = useState(0);
  const cue = useRef(0);
  const [draft, setDraft] = useState<{range:Range; manual:boolean; title:string}>();
  const [queue, setQueue] = useState<{items:Array<Moment>; index:number}>();
  const [embedded, setEmbedded] = useState<string>();
  const [connection, setConnection] = useState<'loading'|'ready'|'manual'>('loading');
  const iframe = useRef<HTMLIFrameElement>(null);
  const controls = useRef<ReturnType<typeof connectPlayer>>();
  const remoteTime = useRef(0);
  const awaitingSeek = useRef<{ms:number; until:number}>();
  const receive = useRef<(update:PlaybackUpdate)=>void>();
  const video = useRef<HTMLVideoElement>(null);
  const [measured, setMeasured] = useState(false);
  const resume = useRef(false);
  const end = useRef<number>();
  const timed = m.fragments.at(-1);
  const duration = Math.max(1,mediaLength || manifest?.duration_ms || timed?.end_ms || (timed?.start_ms ?? 0)+1000);
  const line = m.fragments[current]?.text ?? '';
  const src = manifest?.kind === 'file' && manifest.url?.startsWith(`skaz-media://library/${m.id}?`) ? manifest.url : undefined;
  const link = useMemo(() => manifest?.kind === 'embed' ? playerLink(manifest.url) : undefined, [manifest]);
  const embed = !!link;
  const manual = link?.provider === 'vk' || connection === 'manual';
  const connected = embed && !!embedded && connection === 'ready';
  const unavailable = (!src && !embed) || (failed !== undefined && failed === src);
  const hasTime = !!src || (connected && measured);
  // A transcript can end before a remote video. Only an actual duration may
  // limit a manually entered position, never the last transcribed sentence.
  const limit = mediaLength || manifest?.duration_ms || 2_147_483_647;
  const setClock = useCallback((ms:number) => {
    clock.current = ms;
    if (stamp.current && hasTime) {
      const label = time(ms);
      if (stamp.current.textContent !== label) {stamp.current.textContent = label;}
    }
    const next = lineAt(m.fragments,ms);
    if (next !== cue.current) {
      cue.current = next;
      setCurrent(next);
    }
  }, [m.fragments,hasTime]);
  useLayoutEffect(() => {
    if (stamp.current) {stamp.current.textContent = hasTime ? time(clock.current) : '—:—';}
  }, [hasTime,unavailable]);
  const readClock = useCallback(() => video.current ? Math.round(video.current.currentTime * 1000) : remoteTime.current, []);
  const syncClock = useCallback(() => setClock(readClock()), [setClock,readClock]);
  const seek = useCallback((ms: number, start = false) => {
    if (!Number.isFinite(ms)) {return;}
    const seconds = video.current?.duration;
    const length = seconds && Number.isFinite(seconds) ? Math.round(seconds*1000) : link ? limit : duration;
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
        setMeasured(false);
        setEmbedded(startURL(link,value,start));
      }
    }
  }, [duration,limit,link,connected,embedded,setClock]);
  const [restoredTime,setRestoredTime] = useState<number>();
  const restore = !seg && at === undefined && typeof position === 'number' && (mediaLength || manifest?.duration_ms)
    ? Math.round(duration * position / 100) : undefined;
  if (restore !== undefined && restoredTime === undefined) {setRestoredTime(restore);}
  const starting = useMemo(() =>
    at ?? (seg ? m.fragments.find(f => f.id === seg || String(f.seg) === seg)?.start_ms : undefined) ?? restoredTime ?? 0,
    [at,seg,m.fragments,restoredTime]);
  const previous = useRef<number>();
  const positionOnOpen = useCallback(() => {
    const media = video.current;
    if ((!link && !media?.readyState) || !Number.isFinite(starting) || starting === previous.current) {return;}
    // Only the explicit inbox.js nb-play action can start a local recording.
    // Consume it before play() so a pause, metadata refresh or rerender cannot restart it.
    const first = previous.current === undefined;
    previous.current = starting;
    const start = first && autoplay === true && at !== undefined && at >= 0 && !!media;
    if (first && starting === 0) {
      if (start && media) {void media.play().catch(playbackError);}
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
  const stop = useCallback(() => { end.current = undefined; setQueue(undefined); pause(); }, [pause]);
  const playRange = useCallback((items: Array<Moment>, index = 0, replay = false) => {
    const clip = items[index];
    if (!clip) { stop(); return; }
    seek(clip.target.start_ms,true);
    if (!manual) {end.current = clip.target.end_ms;}
    if (replay) {setQueue({items,index});}
  }, [seek,manual,stop]);
  function tick(ms:number) {
    if (typeof end.current === 'number' && ms >= end.current) {
      if (queue) {playRange(queue.items,queue.index+1,true);}
      else {stop();}
      return;
    }
    setClock(ms);
    progress(Math.min(100,ms*100/duration));
  }
  // Keep the frame listener and handshake stable when transcript or queue state changes.
  useLayoutEffect(() => {
    receive.current = update => {
      if (update.error === 'player') {
        setConnection('manual'); setPlaying(false); setQueue(undefined); end.current = undefined;
        return;
      }
      if (update.ready || update.ms !== undefined) {setConnection('ready');}
      if (update.duration !== undefined) {setLength(update.duration);}
      if (update.playing !== undefined) {setPlaying(update.playing);}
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
        if (!measured) {setMeasured(true);}
        const ms = Math.min(update.duration ?? limit,update.ms);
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
      // A trusted time sample can precede (or replace) the provider's ready event.
      if (update.ready || update.ms !== undefined) {ready = true; clearInterval(handshake);clearTimeout(timeout);}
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
    if (draft || unavailable) {return;}
    resume.current = playing && hasTime;
    if (hasTime) {pause();}
    setDraft({range:around(readClock(),limit),manual:!hasTime,title:hasTime && line ? line : m.title});
  }, [draft, unavailable, playing, hasTime, pause, readClock, limit, line, m.title]);
  const closeDraft = useCallback(() => {
    setDraft(undefined);
    if (resume.current) {
      if (video.current) {void video.current.play().catch(playbackError);}
      else if (connected) {controls.current?.play(true);}
    }
    resume.current = false;
  }, [connected]);
  async function relocate() {
    try {
      const replacement = await api.chooseMovedFile(m.id);
      if (replacement) { await send('PUT',path + '/file',{path:replacement}); playback.reload(); }
    } catch (error) { report(error); }
  }
  useEffect(() => {
    const key = (e:KeyboardEvent) => {
      if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || document.querySelector('.scrim,.pop')) {return;}
      if (draft && e.key === 'Escape') {closeDraft();}
      else if (e.key.toLowerCase() === 'm' && !elementOf(e.target)?.closest('input,textarea,select,[contenteditable]')) {moment();}
      else {return;}
      e.preventDefault();
    };
    document.addEventListener('keydown',key);
    return () => document.removeEventListener('keydown',key);
  }, [moment, draft, closeDraft]);
  const selectedMoment = queue?.items[queue.index];
  const activeLine = tab === 'tr' ? current : 0;
  const pane = useMemo(() => tab === 'tr' ? <Transcript m={m} current={activeLine} duration={duration} seek={seek}
    following={following && !manual} follow={follow} manual={manual} add={clips.add} /> : tab === 'mo' ? <>
    {queue && selectedMoment ? <div className="m52v__q"><Icon name="repeat" /><span>Moment {queue.index+1} of {queue.items.length} · <b>{selectedMoment.title}</b></span>
      <button type="button" className="btn line sm" disabled={queue.index+1 >= queue.items.length} onClick={() => playRange(queue.items,queue.index+1,true)}>Next</button>
      <button type="button" className="btn line sm" onClick={stop}>Stop</button></div>
      : <button type="button" className="btn line sm m52-replay" disabled={!moments.length || unavailable || manual}
        onClick={() => playRange(moments,0,true)}><Icon name="repeat" />Replay moments</button>}
    <ClipCards material={m} clips={clips} show={clip => { if (isMoment(clip)) {playRange([clip]);} }}
      empty="Press M while it plays, or select lines in the transcript." />
  </> : <ol className="r50-toc">{manifest?.chapters.map(c => <li key={c.start_ms}><button type="button" onClick={() => seek(c.start_ms,true)}>
    <span className="t">{c.title}</span><span className="m tnum">{time(c.start_ms)}</span></button></li>)}</ol>,
    [tab, m, activeLine, duration, seek, clips, moments, unavailable, manual, following, manifest, playRange, queue, selectedMoment, stop]);
  const form = draft && <MomentForm range={draft.range} manual={draft.manual} title={draft.title} update={range => setDraft({...draft, range})}
    close={closeDraft} allowed={manifest?.stills === 'allowed'} duration={limit} add={clips.add} />;
  const tools = <><span className="r50p__sep" /><span className="m52__src"><Icon name={embed ? 'link-2' : 'hard-drive'} />
    {m.origin?.file_name || m.origin?.url || m.folder_name}</span>
    {src && <button type="button" className="lnk" onClick={() => openSource(m)}>Show in folder</button>}</>;
  return <MediaShell kind="video" material={m} back={back} tools={tools} side={!!draft || side} setSide={draft ? closeDraft : setSide}
    tabs={[['tr','Transcript'],['mo','Moments',moments.length],['ch','Chapters']]}
    tab={draft ? 'mo' : tab} select={next => {
      if (draft) {closeDraft(); setSide(true);}
      select(next);
    }} pane={form || pane} playing={playing}>
    <main className="m52__stage m52v" data-gone={unavailable}>
      {link && !embedded ? <div className="m52v__load">
        <button type="button" className="btn line sm" onClick={() => setEmbedded(startURL(link,clock.current,false))}>
          Load {names[link.provider]}</button>
      </div> : <div className="m52v__frame">
        {unavailable ? <div className="m52v__gone">
          <b>{manifest?.file_state === 'moved' ? (m.origin?.file_name || 'The file') + ' isn’t where it was' : playback.loading ? <span role="status"><AnimalLoader size="inline"/> Loading…</span> : 'Playback unavailable'}</b>
          <p>{playback.error?.message || 'The transcript and your moments are still here.'}</p>
          <div>{manifest?.file_state === 'moved' && <button type="button" className="btn fill sm" onClick={() => void relocate()}>Find the file…</button>}
            <button type="button" className="btn line sm" onClick={() => {setSide(true); select('tr');}}>Read the transcript</button></div>
        </div> : <>
          {src ? <video className="m52v__cv" src={src} ref={video} controls preload="metadata" playsInline aria-label={m.title}
            onLoadedMetadata={e => {
              const el = e.currentTarget;
              if (Number.isFinite(el.duration)) {setLength(Math.round(el.duration*1000));}
              positionOnOpen();
            }}
            onPlay={() => setPlaying(true)} onPause={() => {syncClock(); setPlaying(false);}}
            onTimeUpdate={e => tick(Math.round(e.currentTarget.currentTime*1000))}
            onEnded={() => { if (queue && queue.index+1 < queue.items.length) {playRange(queue.items,queue.index+1,true);} else {stop();} }}
            onError={() => {setFailed(src); toast('Couldn’t play this file.', 'error');}} />
            : embedded && <iframe ref={iframe} className="m52v__cv" title={m.title} src={embedded}
              allow="autoplay; fullscreen" sandbox="allow-scripts allow-same-origin allow-presentation" />}
        </>}
      </div>}
      {!unavailable && <div className="m52v__row">
        <button type="button" className="btn line sm m52v__mo" onClick={moment} aria-keyshortcuts="M" disabled={!!draft}>
          <Icon name="bookmark-plus" />Moment</button>
        <span className="m52v__time tnum" ref={stamp} />
      </div>}
    </main>
  </MediaShell>;
}
