import {useLayoutEffect} from 'react'
import type {RefObject} from 'react'
import {mark} from '../shared/metrics'
import {isPageHidden} from '../shared/visibility'
import type {BbChatMessage} from '../types'

type Clock = {
  chatId?: string; requestId: string; action: number; queued?: boolean
  bound?: {turnId: string; engine: string; start: number}
  firstMs?: number
  finished?: {done: number; visible: number; prose: boolean}
}
// A watch goes away on tab switches. Keep only bounded, ephemeral clocks.
// No chat ID, receipt, provider turn ID or text enters the metrics buffer.
type Clocks = {sends:Set<Clock>;first:Map<string,number>}
// During development Vite can replace this module between a send and its
// receipt. Keep the same in-memory registry until the document goes away.
function registry(hot?: {data:{clocks?:Clocks}}): Clocks {
  if (hot?.data.clocks) {return hot.data.clocks}
  const sends = new Set<Clock>()
  const first = new Map<string, number>()
  if (hot) {hot.data.clocks = {sends,first}}
  window.addEventListener('paper:library-changed', () => {sends.clear(); first.clear()})
  return {sends,first}
}
const {sends, first} = registry(import.meta.hot)
const turnKey = (chat: string, turn: string) => JSON.stringify([chat, turn])
const day = 86_400_000

function publish(clock: Clock) {
  if (!sends.has(clock) || !clock.chatId || clock.queued === undefined || !clock.bound) {return}
  const {turnId, engine, start} = clock.bound
  const key = turnKey(clock.chatId, turnId)
  const streamed = first.get(key)
  // A quick answer may arrive as a single completed snapshot without deltas.
  const textAt = streamed ?? (clock.finished?.prose ? clock.finished.visible : undefined)
  if (clock.firstMs === undefined && textAt !== undefined && textAt >= start && textAt - clock.action <= day) {
    clock.firstMs = textAt - clock.action
    mark('P34.' + engine, clock.firstMs)
  }
  if (!clock.finished) {return}
  const {done, visible} = clock.finished
  sends.delete(clock)
  first.delete(key)
  if (start > done || done > visible || visible - clock.action > day || (clock.firstMs ?? 0) > visible-clock.action) {return}
  mark('P36.' + engine, visible - clock.action, {
    startMs:start - clock.action, firstMs:clock.firstMs, doneMs:done - clock.action, queued:clock.queued,
  })
}

export function beginTurnTiming(chatId: string | undefined, requestId: string, action: number) {
  const clock:Clock = {chatId, requestId, action}
  for (const other of sends) {
    if (action - other.action > day || (other.requestId === requestId && other.chatId === chatId)) {sends.delete(other)}
  }
  if (sends.size >= 128) {const oldest = sends.values().next().value; if (oldest) {sends.delete(oldest)}}
  sends.add(clock)
  return {
    accept(id: string, queued: boolean) {
      if (chatId && chatId !== id) {sends.delete(clock);return}
      clock.chatId = id
      clock.queued = queued
      publish(clock)
    },
    cancel() {sends.delete(clock)},
  }
}

/** Check the committed element on two consecutive visible frames. A suspended
 * formatter, a background tab or a detached row cannot finish the clock. */
function afterVisibleRender(node: HTMLDivElement, ready: (prose: boolean) => void) {
  let frame = 0
  let visible = typeof IntersectionObserver === 'undefined'
  const observer = visible ? undefined : new IntersectionObserver(entries => {
    visible = entries.at(-1)?.isIntersecting === true
    check()
  })
  const mutations = new MutationObserver(() => check())
  function shown() {
    if (!visible || !node.isConnected || isPageHidden() || node.querySelector('[data-format-pending]')) {return false}
    if (node.checkVisibility && !node.checkVisibility({checkOpacity:true, checkVisibilityCSS:true, contentVisibilityAuto:true})) {return false}
    const box = node.getBoundingClientRect()
    return box.width > 0 && box.height > 0 && box.top < innerHeight && box.bottom > 0 && box.left < innerWidth && box.right > 0
  }
  function content() {
    if (!shown()) {return}
    const text = (node.innerText ?? node.textContent ?? '').trim()
    if (/[\p{L}\p{N}\p{S}]/u.test(text) && !/^Preparing (?:diagram|block)…$/u.test(text)) {return true}
    if (node.querySelector('canvas:not(.animal-loader canvas),svg[role=img],img,table')) {return false}
  }
  function check() {
    if (!visible || isPageHidden()) {cancelAnimationFrame(frame);frame=0;return}
    if (frame) {return}
    frame = requestAnimationFrame(() => {
      frame = 0
      if (content() === undefined) {return}
      frame = requestAnimationFrame(() => {
        frame = 0
        const prose = content()
        if (prose === undefined) {return}
        stop()
        ready(prose)
      })
    })
  }
  function stop() {
    cancelAnimationFrame(frame)
    observer?.disconnect()
    mutations.disconnect()
    document.removeEventListener('paper-visibility',check)
    document.removeEventListener('visibilitychange',check)
  }
  document.addEventListener('paper-visibility',check)
  document.addEventListener('visibilitychange',check)
  observer?.observe(node)
  mutations.observe(node, {subtree:true,childList:true,characterData:true,attributeFilter:['data-format-pending']})
  check()
  return stop
}

function bind(clock: Clock, turnId: string, engine: string, start: number) {
  const bound = clock.bound
  if (clock.finished || !Number.isSafeInteger(start) || clock.action > start || (bound &&
    (bound.turnId !== turnId || bound.start !== start || bound.engine !== engine))) {return false}
  clock.bound ??= {turnId,engine,start}
  publish(clock)
  return true
}

function finish(clock: Clock, done: number, prose: boolean) {
  clock.finished = {done,visible:Date.now(),prose}
  publish(clock)
}

export function useAnswerTiming(root: RefObject<HTMLDivElement>, chatId?: string, turnId?: string,
  message?: BbChatMessage, streaming = false) {
  const requestId = message?.bbAssistant?.requestId
  const start = message?.bbAssistant?.startedAt
  const done = message?.bbAssistant?.completedAt
  const engine = message?.engine
  const valid = !message || (message.role === 'assistant' && !message.failure && !message.bbOriginChatId &&
    !message.bbAssistant?.beforePartial && (!message.bbAssistant || message.bbAssistant.turnId === turnId))
  const complete = message?.state === 'done' && done !== undefined
  useLayoutEffect(() => {
    const node = root.current
    if (!valid || !chatId || !turnId || !node || !sends.size || !(streaming || complete)) {return}
    const clock = requestId && [...sends].find(item => item.chatId === chatId && item.requestId === requestId)
    if (requestId && !clock) {return}
    if (clock && engine && start !== undefined && !bind(clock,turnId,engine,start)) {return}
    const key = turnKey(chatId,turnId)
    if (streaming) {
      if (first.has(key) || ![...sends].some(clock => clock.chatId === chatId)) {return}
      return afterVisibleRender(node, prose => {
        if (!prose || first.has(key)) {return}
        const oldest = first.keys().next().value
        if (first.size >= 128 && oldest) {first.delete(oldest)}
        first.set(key, Date.now())
        if (clock) {publish(clock)}
      })
    }
    if (!clock || !clock.bound || done === undefined || !engine || start === undefined) {return}
    return afterVisibleRender(node, prose => finish(clock,done,prose))
  },[root,chatId,turnId,requestId,complete,streaming,valid,engine,start,done])
}
