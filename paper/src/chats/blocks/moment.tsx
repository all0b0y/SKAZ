import { useEffect, useRef, useState } from 'react'
import { get, go, Icon } from '../../core'
import { AnimalLoader } from '../../shared/AnimalLoader'
import type { KbCitation, KbPlayback } from '../../types'
import { materialPath, time } from '../../wiki/data'
import type { BlockProps } from './types'

// Story F5 uses a decorative waveform. Highlight only the part that has actually played.
const waveform = Array.from({length:96}, (_, i) =>
  Math.round(5 + 18 * Math.abs(Math.sin(i * .7) * Math.cos(i * .23))))

export default function Moment(props: BlockProps<'moment'>) {
  const { block, part } = props
  const { material_id: id, start_ms: start, end_ms: end } = block
  const source = part.sources[block.src[0] ?? -1]
  const citation = source?.type === 'cite' ? source.citation : undefined
  if (!citation?.available || citation.material_id !== id || !/^mat-[a-zA-Z0-9-]{1,128}$/.test(id)
    || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start
    || !Number.isSafeInteger(citation.seg) || citation.seg < 1
    || citation.start_ms === null || citation.start_ms > start || citation.end_ms === null || citation.end_ms < end) {
    return <p className="t-meta">Source unavailable</p>
  }
  return <Excerpt key={[id,start,end].join(':')} {...props} citation={citation} />
}

function Excerpt({ block, citation, refs }: BlockProps<'moment'> & { citation: KbCitation }) {
  const { material_id: id, start_ms: start, end_ms: end } = block
  const ref = useRef<HTMLAudioElement>(null)
  const timer = useRef<number>()
  const [state, setState] = useState<'ready' | 'loading' | 'playing' | 'unavailable'>('ready')
  const [position, setPosition] = useState(start)
  const playing = state === 'playing'
  useEffect(() => {
    const audio = ref.current
    return () => {
      clearTimeout(timer.current)
      if (audio?.hasAttribute('src')) {
        audio.pause()
        audio.removeAttribute('src')
        audio.load()
      }
    }
  }, [])
  function pause(reset: boolean) {
    clearTimeout(timer.current)
    const audio = ref.current
    if (!audio) {return}
    audio.pause()
    if (reset) {audio.currentTime = start / 1000}
    setPosition(audio.currentTime * 1000)
    setState('ready')
  }
  function progress(audio: HTMLAudioElement) {
    const ms = audio.currentTime * 1000
    if (ms >= end) {pause(true); return}
    if (ms >= start) {setPosition(ms)}
  }
  function seek(audio: HTMLAudioElement) {
    audio.currentTime = position >= start && position < end ? position / 1000 : start / 1000
  }
  async function play() {
    const audio = ref.current
    if (!audio) {return}
    setState('loading')
    try {
      if (!audio.hasAttribute('src')) {
        const media = await get<KbPlayback>(materialPath(id) + '/playback')
        if (ref.current !== audio) {return}
        const prefix = 'skaz-media://library/' + id + '?'
        if (media.kind !== 'file' || media.file_state !== 'found' || !media.url?.startsWith(prefix)
          || !/^size=\d+&mtime=\d+$/.test(media.url.slice(prefix.length))
          || (media.duration_ms !== null && end > media.duration_ms)) {
          setState('unavailable')
          return
        }
        audio.src = media.url
      }
      seek(audio)
      await audio.play()
      if (ref.current === audio) {setState(current => current === 'loading' ? 'playing' : current)}
    } catch {
      if (ref.current === audio) {setState(current => current === 'loading' ? 'unavailable' : current)}
    }
  }
  return <div className="b54-mo">
    <button type="button" className="pl" disabled={state === 'loading'} aria-busy={state === 'loading'}
      aria-label={state === 'unavailable' ? 'Open material' : playing ? 'Pause' : 'Play from ' + time(position)}
      onClick={() => {
        if (state === 'unavailable') {go('materials', {m:id,seg:citation.seg,t:start})}
        else if (playing) {pause(false)}
        else {void play()}
      }}>
      {state === 'loading' ? <AnimalLoader size="icon"/> : <Icon name={state === 'unavailable' ? 'external-link' : playing ? 'pause' : 'play'} />}
    </button>
    <div>
      <audio ref={ref} hidden preload="none" onTimeUpdate={event => progress(event.currentTarget)}
        onLoadedMetadata={event => {
          const audio = event.currentTarget
          if (audio.duration * 1000 < end) {
            clearTimeout(timer.current)
            audio.pause()
            setState('unavailable')
          } else {seek(audio)}
        }}
        onPlaying={event => {
          clearTimeout(timer.current)
          timer.current = window.setTimeout(() => pause(true), end - event.currentTarget.currentTime * 1000)
        }}
        onWaiting={() => clearTimeout(timer.current)} onEnded={() => pause(true)}
        onError={() => {clearTimeout(timer.current); setState('unavailable')}}/>
      <div className="wv" aria-hidden="true">{waveform.map((height, i) =>
        <i key={i} className={i < waveform.length * (position - start) / (end - start) ? 'on' : undefined}
          style={{height}} />)}</div>
      <p>{block.text}</p>
      <small>{citation.material_title} · {time(start)}–{time(end)} {refs(block)}</small>
      {state === 'unavailable' && <p role="status">Recording unavailable</p>}
    </div>
  </div>
}
