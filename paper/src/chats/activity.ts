import { useLayoutEffect, useRef, useState } from 'react'
import { isPageHidden } from '../shared/visibility'
import type { BbChatMessage } from '../types'
import type { LiveText } from './stream'

type Tick = (now: number) => void
const listeners = new Set<Tick>()
let timer: number | undefined

function tick() {
  if (isPageHidden()) {return}
  const now = Date.now()
  // A single inherited value advances all hands, including the sidebar.
  document.documentElement.style.setProperty('--s', String(Math.floor(now / 1000) % 60))
  for (const update of listeners) {update(now)}
}

function visibility() {
  window.clearInterval(timer)
  if (!isPageHidden() && listeners.size) {
    tick()
    timer = window.setInterval(tick, 1000)
  }
}

export function useClockTick(active: boolean, update?: Tick) {
  const latest = useRef(update)
  useLayoutEffect(() => {latest.current = update})
  useLayoutEffect(() => {
    if (!active) {return}
    const callback: Tick = now => latest.current?.(now)
    listeners.add(callback)
    if (listeners.size === 1) {
      document.addEventListener('paper-visibility', visibility)
      visibility()
    } else if (!isPageHidden()) {callback(Date.now())}
    return () => {
      listeners.delete(callback)
      if (!listeners.size) {
        window.clearInterval(timer)
        document.removeEventListener('paper-visibility', visibility)
      }
    }
  }, [active])
}

// Opening a tab isn't activity. Native tool fragments have wall times, while
// older snapshots can record the same interval as a start plus duration.
export function lastWorkAt(answers: ReadonlyArray<BbChatMessage>) {
  let last = 0
  for (const answer of answers) {
    const native = answer.bbAssistant
    last = Math.max(last, Date.parse(answer.created_at) || 0, native?.startedAt ?? 0)
    for (const fragment of native?.fragments ?? []) {
      last = Math.max(last, fragment.startedAt ?? 0, fragment.completedAt ?? 0)
    }
    for (const part of answer.parts) {
      if ((part.type !== 'tool' && part.type !== 'web_search') || !part.started_at) {continue}
      const begin = Date.parse(part.started_at)
      const running = part.type === 'tool' ? part.status === 'running' : part.execution === 'running'
      if (Number.isFinite(begin)) {last = Math.max(last, begin, begin + (running ? 0 : part.duration_ms ?? 0))}
    }
  }
  return last
}

export type WorkTiming = { recordedAt: number; turnId?: string; onText?: LiveText['onText'] }

// Snapshots may be replayed with fresh object identities. Only advance the
// quiet clock for a changed tool/plan or a text arrival, never for a poll.
export function useWorkStatus(active: boolean, started: number, step: string, textAt?: () => number, timing?: WorkTiming) {
  const [status, setStatus] = useState<'starting' | 'slow' | 'writing' | number>('starting')
  const changed = useRef(started)
  const previous = useRef<string>()
  const {recordedAt = 0, turnId, onText} = timing ?? {}
  useLayoutEffect(() => {
    previous.current = undefined
    changed.current = started
  }, [started, active, turnId])
  useLayoutEffect(() => {
    if (!active) {return}
    const now = Date.now()
    const updated = previous.current !== undefined && previous.current !== step
    changed.current = updated ? now : Math.max(changed.current, Math.min(now, recordedAt))
    previous.current = step
    if (updated) {setStatus('writing')}
  }, [active, step, started, recordedAt, turnId])
  // Wake a quiet label on the first real delta. While writing, no subscription
  // is needed and further packets only reach the existing prose renderer.
  const waitForText = active && status !== 'writing'
  useLayoutEffect(() => {
    if (waitForText) {return onText?.((id,at) => {
      if (turnId && id !== turnId) {return}
      const latest = Math.max(changed.current,at)
      setStatus(Date.now() - latest >= 30_000 ? latest : 'writing')
    })}
  }, [waitForText, onText, turnId])
  useClockTick(active, now => {
    const written = textAt?.() ?? 0
    const latest = Math.max(changed.current, written)
    if (now - latest >= 30_000) {setStatus(latest)}
    else if (step || written) {setStatus('writing')}
    else {setStatus(now - started >= 10_000 ? 'slow' : 'starting')}
  })
  return status
}

// Do not queue every short step. When the current label has been legible
// for long enough, show the latest available one, even if it already ended.
export function useTurnHandoff(messageId: string | undefined, reload: () => void) {
  const [expired, setExpired] = useState<string>()
  const since = useRef(0)
  const pending = !!messageId && messageId !== expired
  useLayoutEffect(() => {since.current = performance.now()}, [messageId])
  useClockTick(pending, () => {
    if (performance.now() - since.current >= 1000) {
      setExpired(messageId)
      reload()
    }
  })
  return pending
}
