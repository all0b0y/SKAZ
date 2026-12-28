import { isPageHidden } from '../shared/visibility';
import { Fragment, memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { flushSync } from 'react-dom'
import { mark } from '../core'
import { Formatted, prepareMarkdown } from '../shared/markdown'
import { Blocks, hideTokens, knowledgeLabel, LiveParagraph, markAt, markIndex, settle, wholeWords, withoutMarks } from '../shared/liveMarkdown'
import { useClockTick } from './activity'
import { useAnswerTiming } from './turnTiming'
import type { BbChatMessage, BbChatSnapshot, BbLiveAssistantText, KbAnswerBlockPart, KbMessagePart } from '../types'
import { AnswerReference, CheckedBlock } from './answer'
import type { ReferencePart } from './answer'
import { LiveCanvas } from './canvas'
import { CanvasMessage, useCanvasLanguage } from './canvas/state'
import { bbAssistantMessageId, canvasTurnId } from '../../../frontend/src/api/bbCanvas'
import { continuesFence, splitCanvas } from './canvas/messages'
import type { Piece as Written } from './canvas/messages'

type TimedText = BbLiveAssistantText & { eventAt?: number; contextMs?: number; dispatchedAt?: number }
type Shown = { started: number; shownMs?: number }

/**
 * BB sends cumulative snapshots of native fragments. A single RAF writes
 * changed prose. The final, source-resolved Markdown comes from snapshot,
 * never from a transient delta. React owns the containing elements only.
 */
function hasOpenCanvas(text: string): boolean {
  if (!/skaz-canvas/iu.test(text)) {return false}
  const last = splitCanvas(text).at(-1)
  return last?.kind === 'canvas' && !last.closed
}

export function liveActivityPhase(update?: BbLiveAssistantText): 'canvas' | 'writing' | undefined {
  if (!update) {return undefined}
  const tail = update.items.at(-1)?.text ?? ''
  if (!tail) {return undefined}
  return hasOpenCanvas(tail) ? 'canvas' : 'writing'
}

// A snapshot can carry the first words following a tool without a separate
// delta. Earlier text cannot put a later call back into the writing phase.
export function snapshotActivityPhase(answer?: BbChatMessage) {
  if (!answer) {return}
  for (let i = answer.parts.length - 1; i >= 0; --i) {
    const part = answer.parts[i]
    if (part?.type === 'tool' || part?.type === 'permission' || part?.type === 'web_search') {return}
    if (part?.type === 'text' && part.text.trim()) {return hasOpenCanvas(part.text) ? 'canvas' : 'writing'}
  }
}

export class LiveText {
  private latest?: BbLiveAssistantText
  private receivedAt = 0
  private readonly textListeners = new Set<(turnId: string, at: number) => void>()
  onText = (listener: (turnId: string, at: number) => void) => {
    this.textListeners.add(listener)
    return () => {this.textListeners.delete(listener)}
  }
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
  phase(turnId?: string, afterSeq?: number) {
    if (afterSeq !== undefined && (this.latest?.items.at(-1)?.lastSeq ?? 0) <= afterSeq) {return}
    return !turnId || turnId === this.latest?.turnId ? liveActivityPhase(this.latest) : undefined
  }
  waitForResume(engine: BbChatSnapshot['engine']) {
    const clock = { at: Date.now(), engine: engine === 'claude_code' ? 'claude' : engine }
    this.decision = clock
    return () => { if (this.decision === clock) {this.decision = undefined} }
  }
  push(update: TimedText) {
    if (update.withheld) {
      this.cancel()
      this.receivedAt = 0
      this.latest = update
      this.draw?.(update)
      return
    }
    const first = update.items[0]
    if (this.paused || !first) {return}
    if (this.latest?.turnId !== update.turnId) {
      this.cancel()
      this.receivedAt = 0
      this.first = undefined
      this.drawnAt = 0
    }
    const { eventAt, dispatchedAt, contextMs } = update
    if (update.items.some(item => item.offset)) {
      const previous = this.latest?.turnId === update.turnId ? this.latest.items : []
      const items: Array<TimedText['items'][number]> = []
      for (const item of update.items) {
        const {offset, ...rest} = item
        const prior = offset ? previous.find(p => p.fragmentId === item.fragmentId) : undefined
        // Do not render the tail of a packet as complete content on a gap.
        // Reconnection replays full fragments. Snapshots remain authoritative.
        if (offset && (!Number.isSafeInteger(offset) || offset < 0 || !prior || prior.text.length < offset)) {return}
        items.push({...rest, text: prior && offset ? prior.text.slice(0,offset) + item.text : item.text})
      }
      update = {...update,items}
    }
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
      this.first ??= { at: first.createdAt, dispatchedAt, contextMs }
    }
    const changed = update.items.some((item, i) => item.text &&
      (this.latest?.turnId !== update.turnId || item.text !== this.latest.items[i]?.text))
    this.latest = update
    if (changed) {
      // A reconnect delivers the same prose to a fresh subscriber. Its
      // original clock is separate from the live delivery timing metrics.
      const now = Date.now()
      const at = update.lastTextAt
      this.receivedAt = typeof at === 'number' && at > 0 && at <= now ? at : now
      for (const listener of this.textListeners) {listener(update.turnId,this.receivedAt)}
    }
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
    // longer fragments, including those reassembled from multiple packets. New fragments
    // return to the short interval. No polling in the intervening frames.
    const tailText = this.latest.items.at(-1)?.text ?? ''
    const length = tailText.length
    const interval = hasOpenCanvas(tailText) ? 80 : Math.min(150, 48 + length / 270)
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

type Row = { id: string; liveText?: string; parts?: Array<KbMessagePart>; text: string; live: boolean }
type Piece = Written | { kind: 'block'; part: KbAnswerBlockPart } | { kind:'connection';part:ReferencePart }

const renderable = (part:KbMessagePart) => ['answer_block','cite','web_cite','page','connection','knowledge'].includes(part.type)

function piecesOf(row: Row, stopped:boolean, put:(node:ReactNode,key:string)=>string): Array<Piece> {
  const pieces: Array<Piece> = []
  let text = ''
  function flush() {
    if (text) {pieces.push(...splitCanvas(text,stopped ? 'stopped' : 'writing'))}
    text = ''
  }
  for (const part of row.parts ?? [{type:'text' as const,text:row.text}]) {
    if (part.type === 'answer_block' || part.type === 'connection') {
      flush()
      pieces.push(part.type === 'connection' ? {kind:'connection',part} : {kind:'block',part})
    } else if (part.type === 'cite' || part.type === 'web_cite' || part.type === 'page') {
      text += put(<AnswerReference part={part}/>,JSON.stringify(part))
    } else if (part.type === 'text') {text += withoutMarks(part.text)}
    else if (part.type === 'knowledge') {text += '⟦knowledge⟧'}
  }
  flush()
  return pieces
}

/** Fragments in their order on the screen. All but the last are finished and come with checked citations. */
function fragmentsOf(answer: BbChatMessage | undefined, update: BbLiveAssistantText | undefined, questionSeq = 0): Array<Row> {
  if (update?.withheld) {return []}
  const rows = new Map<string, Row>()
  const comments = new Set(answer?.bbAssistant?.fragments.filter(f=>f.phase === 'commentary').map(f=>f.id))
  if (answer) {
    const known = answer.bbAssistant?.fragments ?? [{ id: '', partStart: 0, partEnd: answer.parts.length, liveText:undefined }]
    for (const { id, partStart, partEnd, liveText } of known) {
      if (comments.has(id)) {continue}
      const parts = answer.parts.slice(partStart, partEnd)
      const text = parts.map(part => part.type === 'text' ? part.text : '').join('')
      if (text || parts.some(renderable)) {rows.set(id, { id, liveText, parts, text, live: false })}
    }
  }
  const last = [...rows.keys()].at(-1)
  const latest = answer?.bbAssistant?.fragments.at(-1)?.sourceSeqStart
  for (const { fragmentId, text, firstSeq, lastSeq } of update?.items ?? []) {
    if (firstSeq < questionSeq && !rows.has(fragmentId)) {continue}
    if (comments.has(fragmentId)) {continue}
    if (!rows.has(fragmentId) && latest !== undefined && lastSeq < latest) {continue}
    const id = rows.has(fragmentId) || answer?.bbAssistant || !rows.has('') ? fragmentId : ''
    const existing = rows.get(id)
    const verified = existing?.parts?.some(renderable)
    if (verified && lastSeq <= (answer?.bbAssistant?.fragments.at(-1)?.sourceSeqEnd ?? 0)) {continue}
    if (existing?.parts && existing.liveText && text.startsWith(existing.liveText)) {
      const appended = text.slice(existing.liveText.length)
      if (appended) {rows.set(id, {id, text:existing.text + appended, live:true,
        parts:[...existing.parts,{type:'text',text:appended}]})}
    } else if (text && (!existing || id === last)) {rows.set(id, { id, text, live: true })}
  }
  const joined: Array<Row> = []
  for (const row of rows.values()) {
    const prev = joined.at(-1)
    if (prev && continuesFence(prev.text, row.text)) {
      prev.parts = [...prev.parts ?? [{type:'text' as const,text:prev.text}], ...row.parts ?? [{type:'text' as const,text:row.text}]]
      prev.text += row.text
    } else {joined.push(row)}
  }
  return joined
}

function sameMarks(text: string, a: ReadonlyArray<string>, b: ReadonlyArray<string>) {
  if (!text.includes('\u2E28')) {return true}
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\u2E28' && text[i + 2] === '\u2E29') {
      const idx = markIndex(text.slice(i, i + 3))
      if (a[idx] !== b[idx]) {return false}
    }
  }
  return true
}

type Drawn = { blocks: Blocks; paragraph: LiveParagraph; shown: string }
const Block = memo(function Block({ text, marks, chatId, inline }: {
  text: string; marks: ReadonlyArray<ReactNode>; markKeys: ReadonlyArray<string>; chatId?: string; inline?: boolean
}) {
  return <Formatted text={text} marks={marks} chatId={chatId} inline={inline} />
}, (a, b) => a.text === b.text && a.inline === b.inline && a.chatId === b.chatId && sameMarks(a.text, a.markKeys, b.markKeys))

// A split can replace a selected node with two nodes. Save anchor and focus
// independently so a backward selection stays backward after React commits.
function selectionPoint(root: HTMLElement, node: Node, offset: number) {
  if (!root.contains(node)) {return () => node.isConnected ? { node, offset } : null}
  const range = document.createRange()
  range.selectNodeContents(root)
  range.setEnd(node, offset)
  const position = range.toString().length
  return () => {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    let left = position
    for (let part = walker.nextNode(); part; part = walker.nextNode()) {
      const length = part.textContent?.length ?? 0
      if (left <= length) {return { node: part, offset: left }}
      left -= length
    }
    return null
  }
}

/** Keeps what the reader has selected while the paragraph under it grows. */
function holdSelection(root: HTMLElement | null) {
  const selection = window.getSelection()
  if (!root || !selection || selection.isCollapsed || !selection.anchorNode || !selection.focusNode
    || !(root.contains(selection.anchorNode) || root.contains(selection.focusNode))) {return}
  const { anchorNode, anchorOffset, focusNode, focusOffset } = selection
  const anchor = selectionPoint(root, anchorNode, anchorOffset)
  const focus = selectionPoint(root, focusNode, focusOffset)
  return () => {
    if (selection.anchorNode === anchorNode && selection.focusNode === focusNode
      && selection.anchorOffset === anchorOffset && selection.focusOffset === focusOffset) {return}
    const a = anchor(), b = focus()
    if (a && b) {selection.setBaseAndExtent(a.node, a.offset, b.node, b.offset)}
  }
}

/** The same renderer as a finished answer, word by word. Only the last block is parsed and drawn per update. */
export function StreamingText({ bus, answer, stopped, chatId, questionSeq, inputSeq }: {
  bus: LiveText; answer?: BbChatMessage; stopped: boolean; chatId?: string; questionSeq?: number; inputSeq?: number
}) {
  const own = knowledgeLabel(useCanvasLanguage() === 'ru')
  const root = useRef<HTMLDivElement>(null)
  const written = useRef(0)
  const [update, show] = useState<BbLiveAssistantText>()
  const [quiet, calm] = useState<BbLiveAssistantText>()
  const turnId = answer?.bbAssistant?.turnId
  useEffect(prepareMarkdown, [])
  useLayoutEffect(() => bus.mount(next => {
    if (turnId && turnId !== next.turnId) {return false}
    const keep = holdSelection(root.current)
    flushSync(() => show(next))
    keep?.()
    return true
  }), [bus, turnId])
  // A pause is not the middle of a word.
  useEffect(() => {
    if (!update || stopped) {return}
    const id = window.setTimeout(() => {
      const keep = holdSelection(root.current)
      flushSync(() => calm(update))
      keep?.()
    }, 300)
    return () => clearTimeout(id)
  }, [update, stopped])

  const current = update && (!turnId || update.turnId === turnId) ? update : undefined
  const turn = turnId ?? current?.turnId ?? answer?.id ?? ''
  // A cumulative live update may already contain a second answer before the
  // corresponding history row arrives. Keep that canvas away from the first.
  const queuedSeq = inputSeq ?? (questionSeq !== undefined && current?.items.some(item => item.firstSeq < questionSeq)
    ? questionSeq : undefined)
  const canvas = answer?.bbAssistant ? canvasTurnId(answer)
    : queuedSeq === undefined ? turn : bbAssistantMessageId(turn, queuedSeq)
  useAnswerTiming(root, stopped ? undefined : chatId, turn, answer, true)
  const drawn = useMemo(() => ({ turn, rows: new Map<string, Drawn>() }), [turn])
  const numbers = new Map<string, number>()
  const marks: Array<ReactNode> = []
  const markKeys: Array<string> = []
  const put = (node: ReactNode, key: string) => {
    const idx = marks.push(node) - 1
    markKeys[idx] = key
    return markAt(idx)
  }
  // Numbers follow the order of the sources, as in the finished answer. The place and the link come with the check.
  const token = (value: string) => {
    if (value === 'knowledge') {return put(<span className="kb-cite is-own">{own}</span>, own)}
    const id = /^(?:m:)?(mat-[\w-]{1,96}):/u.exec(value)?.[1]
    if (!id) {return ''}
    const number = numbers.get(id) ?? numbers.size + 1
    numbers.set(id, number)
    return put(<span className="kb-cite" aria-hidden="true">{number}</span>, String(number))
  }
  const rows = fragmentsOf(answer, current, questionSeq ?? answer?.bbAssistant?.inputSeq ?? inputSeq)
  const canvasIndex = {next:0}
  const body = rows.map((row,index) => {
    const pieces = piecesOf(row,stopped,put)
    return <Fragment key={row.id}>{pieces.map((piece, k) => {
      const key = row.id + '#' + k
      if (piece.kind === 'canvas') {return <LiveCanvas key={key} body={piece.body} closed={piece.closed}
        recovered={stopped} canvasIndex={canvasIndex.next++} chatId={chatId}/>}
      if (piece.kind === 'connection') {return <AnswerReference key={key} part={piece.part}/>}
      if (piece.kind === 'block') {return <CheckedBlock key={key} part={piece.part} chatId={chatId} stopped={stopped}
        canvasIndex={piece.part.kind === 'canvas' || piece.part.block?.kind === 'canvas' ? canvasIndex.next++ : undefined}/>}
      const last = index === rows.length - 1 && k === pieces.length - 1
      const growing = last && !stopped
      let state = drawn.rows.get(key)
      if (!state) {drawn.rows.set(key, state = { blocks: new Blocks(), paragraph: new LiveParagraph(), shown: '' })}
      const text = hideTokens(piece.text, token)
      const words = growing && quiet !== current ? wholeWords(text) : text
      // A pause may have shown half a word. It never disappears again.
      state.shown = words.length < state.shown.length && text.startsWith(state.shown) ? text : words
      const { done, last: end, generation } = state.blocks.update(state.shown)
      const tail = state.paragraph.update(end)
      const parts = state.paragraph.pieces
      const partKey = generation + ':' + done.length
      return <Fragment key={key}>
        {done.map((block, i) => <Block key={generation + ':' + i} text={block} marks={marks} markKeys={markKeys} chatId={chatId} />)}
        {parts.length ? <p key={partKey}>
          {parts.map((text, i) => <Fragment key={i}><Block inline text={text} marks={marks} markKeys={markKeys} chatId={chatId} />{' '}</Fragment>)}
          <Block inline text={last ? settle(tail, growing) : tail} marks={marks} markKeys={markKeys} chatId={chatId} />
        </p> : <Block key={partKey} text={last ? settle(end, growing) : end} marks={marks} markKeys={markKeys} chatId={chatId} />}
      </Fragment>
    })}</Fragment>
  })

  const length = rows.reduce((total, row) => total + row.text.length, 0)
  useLayoutEffect(() => {
    written.current = Date.now()
    const caret = root.current?.querySelector<HTMLElement>('.tx-caret')
    if (caret) {caret.hidden = false}
  }, [length, turn])
  useClockTick(!stopped, now => {
    const caret = root.current?.querySelector<HTMLElement>('.tx-caret')
    if (caret && !caret.hidden && now - written.current >= 1000) {caret.hidden = true}
  })
  return <CanvasMessage turnId={canvas}>
    <div ref={root} className={'kb-md' + (stopped ? '' : ' is-streaming tx-live')}>{body}</div>
  </CanvasMessage>
}
