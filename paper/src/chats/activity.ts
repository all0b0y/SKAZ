import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { isPageHidden } from '../shared/visibility'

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

// Snapshots may be replayed with fresh object identities. Only advance the
// quiet clock for a changed tool/plan or a text arrival, never for a poll.
export function useWorkStatus(active: boolean, started: number, step: string, textAt?: () => number) {
  const [status, setStatus] = useState<'starting' | 'slow' | 'writing' | number>('starting')
  const changed = useRef(started)
  const previous = useRef('')
  useLayoutEffect(() => {
    if (!active || previous.current === step) {return}
    previous.current = step
    changed.current = Date.now()
    setStatus('writing')
  }, [active, step])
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
export function useStepLabel(step?: string) {
  const [label, setLabel] = useState<string>()
  const shownAt = useRef(0)
  const next = useRef(step)
  const show = useCallback(() => {
    const now = performance.now()
    if (!next.current || next.current === label || (label && now - shownAt.current < 1200)) {return}
    shownAt.current = now
    setLabel(next.current)
  }, [label])
  useLayoutEffect(() => {
    if (step) {next.current = step}
    show()
  }, [step, show])
  useClockTick(true, show)
  return label
}

// A timeline row can arrive before its matching thread status. Allow one
// watch cycle to reconcile them. In case of a lost event, read once more
// and let the server's idle state win instead of trapping the user in Stop.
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
