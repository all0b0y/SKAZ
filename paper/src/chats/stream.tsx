import { isPageHidden } from '../shared/visibility';
import { diagramFence } from '../shared/diagramHeader'
import { useLayoutEffect, useRef } from 'react'
import { mark } from '../core'
import { useClockTick } from './activity'
import type { BbChatMessage, BbChatSnapshot, BbLiveAssistantText } from '../types'

type TimedText = BbLiveAssistantText & { eventAt?: number; contextMs?: number; dispatchedAt?: number }
type Shown = { started: number; shownMs?: number }

/**
 * BB sends cumulative snapshots of native fragments. A single RAF writes
 * changed prose. The final, source-resolved Markdown comes from snapshot,
 * never from a transient delta. React owns the containing elements only.
 */
export class LiveText {
  private latest?: BbLiveAssistantText
  private receivedAt = 0
  private frame = 0
  private delay = 0
  private drawnAt = 0
  private draw?: (update: BbLiveAssistantText) => boolean
  private sent?: Shown
  private first?: { at: number; dispatchedAt: number; contextMs: number }
  private decision?: { at: number; engine: string }
  private paused = false
  begin(sent: Shown) {
    this.sent = sent
  }
  hasText(turnId?: string) {
    return !!this.latest && (!turnId || this.latest.turnId === turnId) &&
      this.latest.items.some(item => item.text.length > 0)
  }
  textAt(turnId?: string) {
    return !turnId || turnId === this.latest?.turnId ? this.receivedAt : 0
  }
  waitForResume(engine: BbChatSnapshot['engine']) {
    const clock = { at: Date.now(), engine: engine === 'claude_code' ? 'claude' : engine }
    this.decision = clock
    return () => { if (this.decision === clock) {this.decision = undefined} }
  }
  push(update: TimedText) {
    const first = update.items[0]
    if (this.paused || !first) {return}
    if (this.latest?.turnId !== update.turnId) {
      this.cancel()
      this.first = undefined
      this.drawnAt = 0
    }
    const { eventAt, dispatchedAt, contextMs } = update
    if (eventAt !== undefined) {
      // Only the latest event of a coalesced batch can be timed. An initial
      // historical replay is never used for P12 without a live release clock.
      mark('P33', Date.now() - eventAt)
      if (this.decision && eventAt >= this.decision.at) {
        mark('P15.' + this.decision.engine, eventAt - this.decision.at)
        this.decision = undefined
      }
    }
    if (dispatchedAt !== undefined && contextMs !== undefined && first.createdAt >= dispatchedAt) {
      this.first = { at: first.createdAt, dispatchedAt, contextMs }
    }
    if (this.latest?.turnId !== update.turnId || update.items.some((item, i) => item.text && item.text !== this.latest?.items[i]?.text)) {
      this.receivedAt = Date.now()
    }
    this.latest = update
    this.schedule()
  }
  private cancel() {
    cancelAnimationFrame(this.frame)
    window.clearTimeout(this.delay)
    this.frame = 0
    this.delay = 0
  }
  private schedule() {
    if (!this.draw || this.frame || this.delay || this.paused || !this.latest || isPageHidden()) {return}
    // The first fragment gets the next paint. Blink's line layout for one
    // growing paragraph costs more as it gets longer. Coalesce arrivals for
    // longer fragments, bounded even at BB's 32,768-character limit. New fragments
    // return to the short interval. No polling in the intervening frames.
    const length = this.latest.items.at(-1)?.text.length ?? 0
    const interval = Math.min(150, 48 + length / 270)
    const remaining = this.drawnAt + interval - performance.now()
    if (this.drawnAt && remaining > 0) {
      this.delay = window.setTimeout(() => { this.delay = 0; this.schedule() }, Math.ceil(remaining))
      return
    }
    this.frame = requestAnimationFrame(() => {
      this.frame = 0
      if (!this.draw || !this.latest || this.paused || isPageHidden()) {return}
      const start = performance.now()
      if (!this.draw(this.latest)) {return}
      this.drawnAt = start
      if (this.first) {
        const { at, dispatchedAt, contextMs } = this.first
        this.first = undefined
        const elapsed = Date.now() - at
        if (!isPageHidden() && elapsed >= 0) {
          mark('P12', elapsed)
          if (this.sent?.shownMs !== undefined && dispatchedAt >= this.sent.started) {
            mark('P13', this.sent.shownMs + contextMs + elapsed)
          }
        }
        this.sent = undefined
      }
      mark('P17', performance.now() - start)
    })
  }
  mount(write: (value: BbLiveAssistantText) => boolean) {
    this.draw = write
    const visibility = () => {
      if (isPageHidden()) {this.cancel()}
      else {this.schedule()}
    }
    document.addEventListener('paper-visibility', visibility)
    this.schedule()
    return () => {
      this.draw = undefined
      document.removeEventListener('paper-visibility', visibility)
      this.cancel()
    }
  }
  freeze() {
    this.paused = true
    this.first = undefined
    this.sent = undefined
    this.decision = undefined
    this.cancel()
  }
  reset() {
    this.freeze()
    this.latest = undefined
    this.receivedAt = 0
    this.paused = false
  }
}

// Only mask candidates during the stream. The final projection validates the
// entire object and restores ordinary JSON examples that are not SKAZ blocks.
function preview(value: string): string {
  if (!value.includes('```')) {return value}
  const lines = value.split('\n')
  const shown: Array<string> = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? ''
    const open = /^[ \t]{0,12}(?:(?:[-+*]|\d{1,9}[.)])[ \t]{1,4})?(`{3,})([^`]*)$/u.exec(line)
    if (!open) {shown.push(line); continue}
    const fence = open[1] ?? '```'
    const label = open[2]?.trim().toLowerCase()
    let end = i + 1
    let first = ''
    while (end < lines.length) {
      const body = lines[end]?.trim()
      if (body?.startsWith(fence) && /^`+$/u.test(body)) {break}
      if (!first && body) {first = body}
      end++
    }
    if (diagramFence(label, first)) {
      shown.push('Preparing diagram…')
    } else if (label === 'skaz-block' || ((!label || label === 'json') && first.startsWith('{'))) {
      shown.push('Preparing block…')
    } else {
      shown.push(...lines.slice(i, end + 1))
    }
    i = end
  }
  return shown.join('\n')
}

export function StreamingText({ bus, answer, stopped }: { bus: LiveText; answer?: BbChatMessage; stopped: boolean }) {
  const sink = useRef<HTMLSpanElement>(null)
  const caret = useRef<HTMLSpanElement>(null)
  const written = useRef(0)
  useClockTick(!stopped, now => {
    if (caret.current && !caret.current.hidden && now - written.current >= 1000) {caret.current.hidden = true}
  })
  const projection = useRef<{ key: string; parts: Map<string, Text> }>()
  useLayoutEffect(() => {
    const element = sink.current
    if (!element) {return}
    const cursor = caret.current
    function showCursor() {
      written.current = Date.now()
      if (cursor?.hidden) {cursor.hidden = false}
    }
    const turn = answer?.bbAssistant
    // Metadata refreshes return fresh answer objects, including while a
    // fragment is arriving. Preserve its native text node and any selection.
    const key = turn?.turnId ?? answer?.id ?? ''
    if (projection.current?.key !== key) {
      if (projection.current) {element.replaceChildren()}
      projection.current = { key, parts: new Map() }
    }
    const { parts } = projection.current
    if (cursor && !parts.size) {cursor.hidden = true}
    function extend(node: Text, value: string) {
      if (node.data === value) {return}
      showCursor()
      if (!value.startsWith(node.data)) {node.data = value; return}
      const offset = node.length
      if (value.length <= offset) {return}
      // BB already supplied the cumulative string. Setting data keeps the
      // node, but resets selection offsets, so append when the reader selects.
      if (window.getSelection()?.isCollapsed === false) {node.appendData(value.slice(offset))}
      else {node.data = value}
    }
    function add(id: string, raw: string) {
      const value = stopped ? raw : preview(raw)
      const previous = parts.get(id)
      if (previous) {extend(previous, value); return}
      const row = document.createTextNode(value)
      if (parts.size) {element?.append('\n\n')}
      element?.append(row)
      parts.set(id, row)
      if (value) {showCursor()}
    }
    if (turn && answer) {
      for (const fragment of turn.fragments) {
        const value = answer.parts.slice(fragment.partStart, fragment.partEnd)
          .map(part => part.type === 'text' ? part.text : '').join('')
        if (value) {add(fragment.id, value)}
      }
    } else if (answer) {
      const value = answer.parts.map(part => part.type === 'text' ? part.text : '').join('')
      if (value) {add('', value)}
    }
    return bus.mount(update => {
      if (turn && turn.turnId !== update.turnId) {return false}
      for (const item of update.items) {
        const node = parts.get(item.fragmentId) ?? (!turn ? parts.get('') : undefined)
        if (!node) {
          if (item.text) {add(item.fragmentId, item.text)}
          continue
        }
        // Completed items may contain corrections. Earlier cumulative deltas
        // never truncate an already newer, authorized timeline fragment.
        extend(node, stopped ? item.text : preview(item.text))
      }
      return true
    })
  }, [answer, bus, stopped])
  return <div className={'kb-md' + (stopped ? '' : ' is-streaming tx-live')} style={{ whiteSpace: 'pre-wrap' }}>
    <span ref={sink} className="has-on" />{!stopped && <span ref={caret} className="tx-caret has-on" aria-hidden="true" />}
  </div>
}
