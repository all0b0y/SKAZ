import { memo, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { KbPlayback } from '../../api/kb/types.gen';
import { isDom } from '../../lib/isDom';
import { errorText } from '../api/client';
import { getPlayback, locateMedia } from '../api/playback';
import { useLoad } from '../document/useLoad';
import { formatTime } from '../library/materialMeta';
import { translationBySeg } from '../material/segments';
import { FragmentSpan, Transcript } from '../material/Transcript';
import type { TranscriptProps } from '../material/Transcript';
import { useServices } from '../state/context';
import { Button, Icon, IconButton, Segmented } from '../ui';
import { canSetRate, siteCommand, siteEvent } from './sitePlayer';
import { useAskClip, useClips } from './useClips';
import { MomentEditor, MomentList, momentsOf, newMoment, selectedSpeech } from './Moments';
import type { Moment, Draft } from './Moments';
import './media.css';

export function MediaReader(props: TranscriptProps) {
  const { client } = useServices();
  const { id } = props.material;
  const { state, reload, set } = useLoad(id, () => getPlayback(client, id));
  if (state.value && state.value.kind !== 'none') {
    return <Player key={state.value.url ?? 'moved'} transcript={props} source={state.value} onLocate={set} reload={reload} />;
  }
  return <>
    {state.load === 'error' && <p role="alert">{state.error} <Button size="sm" onClick={reload}>Try again</Button></p>}
    <Transcript {...props} />
  </>;
}

type Tab = 'transcript' | 'chapters' | 'moments';
type PlayerProps = {
  transcript: TranscriptProps;
  source: KbPlayback;
  onLocate: (source: KbPlayback) => void;
  reload: () => void;
};

function Player({ transcript, source, onLocate, reload }: PlayerProps) {
  const { material } = transcript;
  const { client, bridge } = useServices();
  const local = useRef<HTMLVideoElement>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const container = useRef<HTMLDivElement>(null);
  const playerId = useId();
  const [tab, setTab] = useState<Tab>('transcript');
  const [side, setSide] = useState(true);
  const [fill, setFill] = useState(false);
  const [follow, setFollow] = useState(true);
  const [captions, setCaptions] = useState(true);
  const [playing, setPlaying] = useState(false);
  const [hover, setHover] = useState<number | null>(null);
  const [rate, setRate] = useState(1);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(() => (source.duration_ms ?? material.fragments.at(-1)?.end_ms ?? 0) / 1000);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const clips = useClips(material.id);
  const moments = momentsOf(clips);
  const ask = useAskClip(material);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [selection, setSelection] = useState<ReturnType<typeof selectedSpeech>>(null);
  const [replay, setReplay] = useState<{ items: Array<Moment>; index: number } | null>(null);
  const replaying = replay?.items[replay.index];
  const moved = source.file_state === 'moved';
  const embed = source.kind === 'embed';
  const origin = embed && source.url ? new URL(source.url).origin : '';
  const active = useMemo(() => {
    const lines = material.fragments;
    let lo = 0;
    let hi = lines.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if ((lines[mid]?.start_ms ?? 0) <= time * 1000) { lo = mid + 1; } else { hi = mid; }
    }
    return lines[lo - 1];
  }, [material.fragments, time]);
  const current = source.chapters.filter((c) => c.start_ms <= time * 1000).at(-1);
  const showTranscript = () => { setTab('transcript'); setSide(true); };

  const play = useCallback(() => {
    setError('');
    if (frame.current) { siteCommand(frame.current, 'play'); }
    if (local.current) {
      void local.current.play().catch(() => setError('SKAZ couldn’t play this file. Check the original in its folder.'));
    }
  }, []);
  const pause = useCallback(() => {
    local.current?.pause();
    if (frame.current) { siteCommand(frame.current, 'pause'); }
  }, []);
  function togglePlay() {
    if (playing) { pause(); } else { play(); }
  }
  const seek = useCallback((seconds: number, start = false) => {
    if (moved) { return; }
    const next = Math.max(0, Math.min(seconds, duration || Infinity));
    if (local.current) { local.current.currentTime = next; }
    if (frame.current) { siteCommand(frame.current, 'seek', next); }
    setTime(next);
    if (start && !playing) { play(); }
  }, [duration, moved, play, playing]);
  const startQueue = useCallback((items: Array<Moment>, index = 0) => {
    const item = items[index];
    if (!item) { pause(); setReplay(null); return; }
    setReplay({ items, index });
    seek(item.target.start_ms / 1000, true);
  }, [seek, pause]);

  const updateTime = useCallback((seconds: number) => {
    setTime(seconds);
    if (replay && replaying && seconds * 1000 >= replaying.target.end_ms) {
      startQueue(replay.items, replay.index + 1);
    }
  }, [replay, replaying, startQueue]);

  useEffect(() => {
    if (!embed) { return undefined; }
    const handle = (event: MessageEvent<unknown>) => {
      if (!frame.current) { return; }
      const update = siteEvent(frame.current, event);
      if (!update) { return; }
      if (update.playing !== null) { setPlaying(update.playing); }
      if (update.time !== null) { updateTime(update.time); }
      if (update.duration !== null) { setDuration(update.duration); }
      if (update.error) { setError('The source could not play this video.'); }
    };
    window.addEventListener('message', handle);
    return () => window.removeEventListener('message', handle);
  }, [embed, updateTime]);

  function moment(existing?: Moment) {
    if (!existing && (moved || !duration)) { return; }
    if (playing) { pause(); }
    const a = Math.max(0, Math.round(time) * 1000 - 5000);
    const b = Math.min(Math.round(duration * 1000), a + 30_000);
    setDraft(existing ? { a: existing.target.start_ms, b: existing.target.end_ms, title: existing.title, existing, resume: playing }
      : newMoment(a, b, active?.text ?? '', playing));
  }

  function speed(value: number) {
    if (local.current) { local.current.playbackRate = value; }
    if (frame.current) { siteCommand(frame.current, 'rate', value); }
    setRate(value);
  }
  async function findFile() {
    if (busy) { return; }
    setError('');
    setBusy(true);
    try {
      if (moved && bridge.chooseMovedFile) {
        const path = await bridge.chooseMovedFile(material.id);
        if (path) { onLocate(await locateMedia(client, material.id, path)); }
      } else if (!await bridge.showMaterialFile?.(material.id)) {
        reload();
        setError('The file could not be shown in its folder.');
      }
    } catch (error_) { setError(errorText(error_)); }
    finally { setBusy(false); }
  }

  const label = playing ? 'Pause' : 'Play';
  const names = [{ label: 'Transcript', value: 'transcript' },
    { label: moments.length ? 'Moments ' + moments.length : 'Moments', value: 'moments' },
    { label: 'Chapters', value: 'chapters' }] as const;
  return <div className="kb-player" ref={container} data-fill={fill} tabIndex={0} role="region" aria-label="Media player"
    onKeyDown={(e) => {
      if (e.key === 'Escape' && fill) { setFill(false); e.stopPropagation(); return; }
      if (moved || e.altKey || e.ctrlKey || e.metaKey || !isDom(e.target, HTMLElement)
          || e.target.closest('button, input, select, textarea, [contenteditable]')) { return; }
      switch (e.key.toLowerCase()) {
        case ' ': case 'k': togglePlay(); break;
        case 'm': moment(); break;
        case 'j': seek(time - 10); break;
        case 'l': seek(time + 10); break;
        case 'c': setCaptions(!captions); break;
        case 'f': setFill(!fill); break;
        default: return;
      }
      e.preventDefault();
      e.stopPropagation();
    }}>
    <header>
      {fill && <strong>{material.title}</strong>}
      <span title={source.path ?? material.origin?.url ?? undefined}>
        {embed ? 'Plays from the course page' : moved ? source.path : 'Plays from ' + source.path}
      </span>
      <IconButton icon="panelRight" label="Side panel" aria-pressed={side} onClick={() => setSide(!side)} />
    </header>
    <div className="kb-player__body">
      <div className="kb-player__stage">
        {moved ? <div className="kb-player__moved">
          <strong>{source.path?.split(/[\\/]/).at(-1)} isn’t where it was</strong>
          <p>{source.path} was moved or deleted. The transcript and your moments are still here. Show SKAZ the file to play it again.</p>
          {bridge.chooseMovedFile && <Button size="sm" busy={busy} onClick={() => void findFile()}>Find the file…</Button>}
          <Button size="sm" variant="outline" onClick={showTranscript}>Read the transcript</Button>
        </div> : <div className="kb-player__frame" data-embed={embed}>
          {embed ? <iframe ref={frame} id={playerId} title={material.title} src={source.url ?? undefined}
            sandbox="allow-scripts allow-same-origin allow-presentation" allow="autoplay; fullscreen; encrypted-media; picture-in-picture"
            referrerPolicy="strict-origin-when-cross-origin" onLoad={() => frame.current && siteCommand(frame.current, 'init')} />
            : <video ref={local} src={source.url ?? undefined} aria-label={material.title} playsInline preload="metadata"
              onClick={() => { container.current?.focus(); togglePlay(); }}
              onLoadedMetadata={(e) => { if (Number.isFinite(e.currentTarget.duration)) { setDuration(e.currentTarget.duration); } }}
              onTimeUpdate={(e) => updateTime(e.currentTarget.currentTime)} onPlay={() => setPlaying(true)}
              onPause={() => setPlaying(false)} onEnded={() => setPlaying(false)}
              onError={() => { setError('SKAZ couldn’t play this file. Check the original in its folder.'); reload(); }} />}
          {replay && replaying && <div className="kb-player__queue">
            <span>Moment {replay.index + 1} of {replay.items.length} · <b>{replaying.title}</b></span>
            <button type="button" disabled={replay.index + 1 >= replay.items.length}
              onClick={() => startQueue(replay.items, replay.index + 1)}>Next</button>
            <button type="button" onClick={() => startQueue([])}>Stop</button>
          </div>}
          <div className="kb-player__overlay">
            <div className="kb-player__caption" aria-live="off">
              {captions && active && (active.end_ms === null || active.end_ms >= time * 1000) && <span>{active.text}</span>}
            </div>
            <div className="kb-player__timeline"
              onPointerMove={(e) => {
                const box = e.currentTarget.getBoundingClientRect();
                if (box.width) { setHover(Math.round(duration * Math.min(1, Math.max(0, (e.clientX - box.left) / box.width)))); }
              }}
              onPointerLeave={() => setHover(null)}>
              {hover !== null && duration > 0 && <div className="kb-player__preview"
                style={{ left: Math.min(77, Math.max(23, hover * 100 / duration)) + '%' }}>
                {!embed && material.kind === 'video' && source.url && <FramePreview url={source.url} position={hover} />}
                {formatTime(hover * 1000)} {source.chapters.filter((c) => c.start_ms <= hover * 1000).at(-1)?.title}
              </div>}
              {duration > 0 && source.chapters.map((chapter) =>
                <i key={chapter.start_ms} style={{ left: chapter.start_ms / (duration * 10) + '%' }} />)}
              {duration > 0 && moments.map(({ id, target }) => <span key={id} className="kb-player__mark" style={{
                left: target.start_ms / (duration * 10) + '%', width: (target.end_ms - target.start_ms) / (duration * 10) + '%',
              }} />)}
              <input type="range" aria-label="Time" value={time} min={0} max={duration} step="0.1" disabled={!duration}
                aria-valuetext={formatTime(time * 1000)} onChange={(e) => seek(e.currentTarget.valueAsNumber)} />
            </div>
            <div className="kb-player__controls">
              <button type="button" aria-label={label} onClick={playing ? pause : play}><Icon name={playing ? 'pause' : 'play'} /></button>
              <button type="button" aria-label="Back 10 seconds" onClick={() => seek(time - 10)}><Icon name="flip" size={16} /></button>
              <button type="button" aria-label="Forward 10 seconds" onClick={() => seek(time + 10)}><Icon name="flip" size={16} /></button>
              <span>{formatTime(time * 1000)} / {formatTime(duration * 1000)}</span>
              <span className="kb-player__chapter">{current?.title}</span>
              {canSetRate(origin) && <select aria-label="Speed" value={rate} onChange={(e) => speed(Number(e.target.value))}>
                {[0.75, 1, 1.25, 1.5, 1.75, 2].map((value) => <option key={value} value={value}>{value}×</option>)}
              </select>}
              <button type="button" aria-label="Captions" aria-pressed={captions} onClick={() => setCaptions(!captions)}>CC</button>
              <button type="button" aria-label="Save a moment" className="kb-player__moment"
                disabled={!duration} onClick={() => moment()}>Moment</button>
              <button type="button" aria-label="Fill the window" aria-pressed={fill} onClick={() => setFill(!fill)}>
                <Icon name={fill ? 'collapse' : 'expand'} size={16} /></button>
            </div>
          </div>
        </div>}
        {error && <p role="alert">{error}</p>}
        {!moved && <p className="kb-player__keep">
          {source.stills === 'allowed' ? 'SKAZ keeps the transcript, saved stills and your moments.' : 'SKAZ keeps only the transcript and your moments.'}{' '}
          {embed && material.origin?.url && <a href={material.origin.url} target="_blank" rel="noreferrer noopener">Open original</a>}
          {!embed && bridge.showMaterialFile && <button type="button" className="kb-link" disabled={busy} onClick={() => void findFile()}>Show in folder</button>}
        </p>}
      </div>
      {side && <section className="kb-player__side">
        <Segmented<Tab> size="sm" value={tab} onChange={setTab} label="Media panel" options={names} />
        {tab === 'transcript' ? <>
          {!moved && <label><input type="checkbox" checked={follow} onChange={(e) => setFollow(e.currentTarget.checked)} /> Follow the video</label>}
          {selection && <div className="kb-area__tools">
            <Button size="sm" onClick={() => {
              if (playing) { pause(); }
              setDraft(newMoment(selection.a, selection.b, selection.text, playing));
              setSelection(null);
              window.getSelection()?.removeAllRanges();
            }}>Save moment</Button>
            <Button size="sm" onClick={() => {
              setFill(false);
              ask(selection.text, selection.seg, formatTime(selection.a));
              setSelection(null);
            }}>Ask</Button>
            <IconButton size="sm" icon="close" label="Clear selection" onClick={() => setSelection(null)} />
          </div>}
          <TimedTranscript transcript={transcript} active={active?.seg} follow={playing && follow}
            moved={moved} seek={seek} select={setSelection} />
        </> : tab === 'moments' ? <MomentList clips={clips} moved={moved} play={startQueue} edit={moment}
          remove={(item) => {
            if (replay?.items.some((q) => q.id === item.id)) { startQueue([]); }
            void clips.remove(item);
          }} /> : <div className="kb-player__lines">
          {!source.chapters.length && <p className="kb-muted">This source has no chapter markers.</p>}
          {source.chapters.map((chapter) => <button key={chapter.start_ms} type="button" className="kb-player__line"
            disabled={moved} aria-current={chapter === current} onClick={() => seek(chapter.start_ms / 1000, true)}>
            <time>{formatTime(chapter.start_ms)}</time>{chapter.title}
          </button>)}
        </div>}
      </section>}
    </div>
    {draft && <MomentEditor draft={draft} clips={clips} duration={Math.round(duration * 1000)} stills={source.stills === 'allowed'}
      close={(saved) => {
        if (saved) { setSide(true); setTab('moments'); }
        if (draft.resume) { play(); }
        setDraft(null);
      }} />}
  </div>;
}

function FramePreview({ url, position }: { url: string; position: number }) {
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const timer = setTimeout(() => { if (ref.current) { ref.current.currentTime = position; } }, 120);
    return () => clearTimeout(timer);
  }, [position]);
  return <video ref={ref} aria-hidden="true" src={url} muted playsInline preload="metadata" />;
}

const TimedTranscript = memo(function TimedTranscript({ transcript, active, follow, moved, seek, select }: {
  select: (range: ReturnType<typeof selectedSpeech>) => void;
  transcript: TranscriptProps;
  active?: number;
  follow: boolean;
  moved: boolean;
  seek: (seconds: number, play: boolean) => void;
}) {
  const lines = useRef<HTMLDivElement>(null);
  const translation = translationBySeg(transcript.material.translation);
  useEffect(() => {
    if (follow && !document.hidden) {
      lines.current?.querySelector('[aria-current="true"]')?.scrollIntoView?.({ block: 'nearest' });
    }
  }, [active, follow]);
  if (transcript.view !== 'original' && !translation) { return <Transcript {...transcript} />; }
  const capture = () => {
    if (lines.current) { select(selectedSpeech(transcript.material, window.getSelection(), lines.current)); }
  };
  return <div className="kb-player__lines" ref={lines} onMouseUp={capture} onKeyUp={capture}>
    {transcript.material.fragments.map((f) => <div key={f.id} className="kb-player__line" aria-current={f.seg === active}>
      {f.start_ms !== null && <button type="button" disabled={moved} onClick={() => seek((f.start_ms ?? 0) / 1000, true)}>
        <time>{formatTime(f.start_ms)}</time>
      </button>}
      <div>
        {f.speaker && <small>{f.speaker} · </small>}
        <FragmentSpan fragment={f} props={transcript} translation={translation} />
        {transcript.view === 'both' && translation && <p>{translation.get(f.seg)}</p>}
      </div>
    </div>)}
  </div>;
});
