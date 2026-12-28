import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { Icon, useLook } from '../core'
import { isElement } from '../shared/dom'
import { AnimalLoader } from '../shared/AnimalLoader'
import type { BbChatCursor, BbChatMessage } from '../types'
import { bbChatHistoryPrefix } from '../../../frontend/src/kb/api/bbChatClient'
import { ChatReadError, chatRequest, mergePages } from './model';
import type { Conversation } from './model';

type Previous = { messages: Array<BbChatMessage>; cursor: BbChatCursor | null }

export function useHistory(conversation: Conversation, scan: boolean) {
  const { chat, older, source } = conversation
  const screen = useRef<HTMLDivElement>(null)
  const scroll = useRef<HTMLDivElement>(null)
  const [previous, setPrevious] = useState<Previous>()
  const [localLimit, setLocalLimit] = useState(40)
  const [failure, setFailure] = useState<string>()
  const [unverified, setUnverified] = useState(false)
  const [loadingOlder, setLoadingOlder] = useState(false)
  const pending = useRef(false)
  const alive = useRef(true)
  const scopeRevision = useRef(0)
  const [retired, retire] = useState<WeakSet<Array<BbChatMessage>>>(() => new WeakSet())
  const checking = retired.has(chat.messages)
  const anchor = useRef<{ element: HTMLElement; top: number }>()
  const cursor = previous ? previous.cursor : older
  const local = source === 'archive'
  const hasOlder = !checking && (local ? chat.messages.length > localLimit : !!cursor)
  const messages = useMemo(() => checking ? [] :
    local ? chat.messages.slice(-localLimit) : mergePages(previous?.messages ?? [], chat.messages),
    [chat.messages, previous, local, localLimit, checking])
  useLayoutEffect(() => {
    if (local) {return}
    const event = 'paper:scope:' + chat.id
    const reset = () => {
      scopeRevision.current++
      pending.current = false
      anchor.current = undefined
      setLoadingOlder(false)
      setFailure(undefined)
      setUnverified(false)
      setPrevious(undefined)
      retire(new WeakSet([chat.messages]))
    }
    window.addEventListener(event,reset)
    return () => window.removeEventListener(event,reset)
  },[chat.id,chat.messages,local])
  // A new send advances BB's trailing page. Keep rows which just crossed
  // its boundary so reading back never develops a gap between cursors.
  const tail = useRef(conversation)
  useLayoutEffect(() => {
    const prior = tail.current
    tail.current = conversation
    if (retired.has(prior.chat.messages)) {return}
    if (local || prior === conversation || !prior.chat.messages.length) {return}
    const leading = chat.messages[0]?.id
    const shift = prior.chat.messages.findIndex(row => row.id === leading)
    if (shift < 0) {setPrevious(undefined)}
    else if (older?.native !== undefined && older.anchorId !== prior.older?.anchorId) {
      // A repeated question keeps the same leading id while work fragments
      // move off the page. Preserve their link to history already loaded.
      setPrevious(old => old && {
        messages: mergePages(old.messages, bbChatHistoryPrefix(prior.chat.messages, chat.messages)),
        cursor: old.cursor,
      })
    }
    else if (shift > 0) {setPrevious(old => ({
      messages: mergePages(old?.messages ?? [], prior.chat.messages.slice(0, shift)),
      cursor: old ? old.cursor : prior.older,
    }))}
  }, [conversation, chat.messages, local, retired, older])
  const sticky = useRef(true)
  const setFollowing = useCallback((value: boolean) => { sticky.current = value }, [])
  const rail = useRef<HTMLDivElement>(null)
  const dock = useRef<HTMLDivElement>(null)
  const scrolling = useRef(0)
  const { motion } = useLook()
  const behavior = motion === 'calm' ? 'auto' : 'smooth'
  const loadMore = useCallback(async (retry = false) => {
    if (!hasOlder || pending.current || (failure && !retry)) {return}
    if (retry) {setFailure(undefined); setUnverified(false)}
    pending.current = true
    const revision = scopeRevision.current
    try {
      let page: Previous | undefined
      if (cursor && !local) {
        setLoadingOlder(true)
        const reply = await chatRequest({ op: 'snapshot', chatId: chat.id, before: cursor })
        if (reply.kind !== 'snapshot' || reply.chat.id !== chat.id) {throw new Error('Can’t load older messages.')}
        if (reply.older && cursor.anchorId === reply.older.anchorId && cursor.anchorSeq === reply.older.anchorSeq &&
          cursor.segmentId === reply.older.segmentId) {
          throw new Error('Couldn’t advance through chat history.')
        }
        page = { messages: reply.chat.messages, cursor: reply.older }
      }
      if (!alive.current || revision !== scopeRevision.current) {return}
      const first = scroll.current?.querySelector<HTMLElement>('.turn')
      if (first) {anchor.current = { element: first, top: first.offsetTop }}
      if (page) {
        const earlier = page
        setPrevious(old => ({ ...earlier, messages: mergePages(earlier.messages, old?.messages ?? []) }))
      }
      else {setLocalLimit(n => n + 40)}
    } catch (error) {
      if (revision !== scopeRevision.current) {return}
      pending.current = false
      if (alive.current) {
        setUnverified(error instanceof ChatReadError)
        setFailure(error instanceof Error ? error.message : 'Can’t load older messages.')
      }
    } finally {
      if (alive.current && !local && revision === scopeRevision.current) {setLoadingOlder(false)}
    }
  }, [hasOlder, failure, cursor, local, chat.id])
  useEffect(() => {
    if (!unverified) {return}
    const timer = window.setTimeout(() => void loadMore(true), 1000)
    return () => window.clearTimeout(timer)
  }, [unverified, loadMore])

  useLayoutEffect(() => {
    pending.current = false
    const saved = anchor.current
    if (saved && scroll.current && saved.element.isConnected) {
      scroll.current.scrollTop += saved.element.offsetTop - saved.top
    }
    anchor.current = undefined
  }, [previous, localLimit])

  useEffect(() => {
    if (!hasOlder || failure) {return}
    if (scan || (scroll.current && scroll.current.scrollHeight <= scroll.current.clientHeight + 1)) {
      const frame = requestAnimationFrame(() => void loadMore())
      return () => cancelAnimationFrame(frame)
    }
  }, [hasOlder, failure, scan, loadMore, localLimit])

  const markPosition = useCallback((dist: number, target = 0) => {
    const sc = scroll.current
    const strip = rail.current
    const data = dock.current?.dataset
    if (data?.compact !== undefined) {
      const away = String(dist >= 220)
      if (data.away !== away) {data.away = away}
      if (dist < 48 && data.compact !== 'false') {data.compact = 'false'}
    }
    if (!sc || !strip || strip.hidden) {return}
    // At the bottom the current answer is known. Looking up turn offsets
    // here can force layout of earlier content-visibility:auto rows.
    if (dist < 2 && strip.lastElementChild?.hasAttribute('aria-current')) {return}
    const buttons = strip.querySelectorAll<HTMLButtonElement>('.ch-dot')
    let active = buttons.item(buttons.length - 1)
    if (dist >= 2) {
      const turns = sc.querySelectorAll<HTMLElement>('.turn')
      let low = 0, high = Math.min(turns.length, buttons.length) - 1
      while (low < high) {
        const mid = Math.ceil((low + high) / 2)
        if ((turns[mid]?.offsetTop ?? Infinity) <= target) {low = mid}
        else {high = mid - 1}
      }
      active = buttons.item(low)
    }
    if (!active || active.hasAttribute('aria-current')) {return}
    if (strip.scrollHeight > strip.clientHeight) {
      const top = active.offsetTop
      if (top < strip.scrollTop || top + active.offsetHeight > strip.scrollTop + strip.clientHeight) {
        strip.scrollTop = top - strip.clientHeight / 2
      }
    }
    strip.querySelector('[aria-current=true]')?.removeAttribute('aria-current')
    active.setAttribute('aria-current', 'true')
  }, [])

  useLayoutEffect(() => {
    const field = dock.current
    const sc = scroll.current
    const column = sc?.querySelector<HTMLElement>('.ch-col')
    if (!field || !sc || !column) {return}
    alive.current = true
    let oldHeight = -1
    const follow = (entries?: Array<ResizeObserverEntry>) => {
      const box = entries?.find(entry => entry.target === field)?.borderBoxSize[0]
      const height = entries ? box ? Math.round(box.blockSize) : oldHeight : field.offsetHeight
      if (height !== oldHeight) {
        oldHeight = height
        screen.current?.style.setProperty('--dock-h', oldHeight + 'px')
      }
      if (sticky.current) {
        sc.scrollTop = sc.scrollHeight
        markPosition(0)
      } else {
        const top = sc.scrollTop, view = sc.clientHeight
        markPosition(sc.scrollHeight - top - view, top + view * 0.3)
      }
    }
    follow()
    const size = new ResizeObserver(follow)
    size.observe(column)
    size.observe(field, { box: 'border-box' })
    function user() { scrolling.current = performance.now() + 850 }
    sc.addEventListener('wheel', user, { passive: true })
    sc.addEventListener('touchmove', user, { passive: true })
    const pointer = (event: PointerEvent) => { if (event.target === sc) {user()} }
    sc.addEventListener('pointerdown', pointer)
    return () => {
      alive.current = false
      size.disconnect()
      sc.removeEventListener('wheel', user)
      sc.removeEventListener('touchmove', user)
      sc.removeEventListener('pointerdown', pointer)
    }
  }, [markPosition])
  const onScroll = () => {
    const sc = scroll.current
    if (!sc) {return}
    const top = sc.scrollTop
    const view = sc.clientHeight
    const dist = sc.scrollHeight - top - view
    const user = scrolling.current > performance.now()
    const field = dock.current
    if (user) {sticky.current = dist < 48}
    if (user && field?.dataset.compact !== undefined && field.dataset.compact !== String(dist > 160)
      && !(field.contains(document.activeElement) && field.querySelector<HTMLTextAreaElement>('.cmp__field')?.value.trim())) {
      field.dataset.compact = String(dist > 160)
    }
    if (top < 220 && !sticky.current) {void loadMore()}
    markPosition(dist, top + view * 0.3)
  }
  const jump = useCallback((index?: number) => {
    const sc = scroll.current
    if (!sc) {return}
    const turn = index === undefined ? undefined : sc.querySelectorAll<HTMLElement>('.turn')[index]
    scrolling.current = 0
    sticky.current = !turn
    sc.scrollTo({ top: turn ? turn.offsetTop - 16 : sc.scrollHeight, behavior })
    if (turn && turn.offsetTop < 290) {void loadMore()}
  }, [behavior, loadMore])

  return { messages, screen, scroll, rail, dock, jump, onScroll, setFollowing, hasOlder, loadingOlder, failure,
    retry: () => void loadMore(true),
    keyScroll: () => { scrolling.current = performance.now() + 850 } }
}

// Highlight ranges without replacing React-owned text nodes, which also
// keeps selection and future incremental updates intact.
const highlights = window.CSS?.highlights
const Marker = window.Highlight
const searchable = '.q, .msg--asst .kb-md'
const boundary = 'p,div,li,pre,br,td,th,h1,h2,h3,h4,h5,h6,blockquote,section'
const excluded = 'button:not(.m50-tok--sent),script,style,[hidden],[aria-hidden="true"],[role="button"],details:not([open]) > :not(summary)'

// Index one rendered paragraph at a time. JS match offsets and DOM Range
// offsets are both UTF-16, including when an inline link splits a phrase.
export function findText(root: HTMLElement, query: string, rows?: WeakMap<Element, Array<Range>>) {
  const matches: Array<Range> = []
  if (!query.trim()) {return matches}
  const pattern = new RegExp(query.trim().replaceAll(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`), 'giu')
  let text = ''
  const chunks: Array<{node: Node; start: number}> = []
  function flush() {
    let cursor = 0
    for (const match of text.matchAll(pattern)) {
      const start = match.index
      const end = start + match[0].length
      while ((chunks[cursor + 1]?.start ?? Infinity) <= start) {cursor++}
      const first = chunks[cursor]
      while ((chunks[cursor + 1]?.start ?? Infinity) < end) {cursor++}
      const last = chunks[cursor]
      if (!first || !last) {continue}
      const range = document.createRange()
      range.setStart(first.node, start - first.start)
      range.setEnd(last.node, end - last.start)
      matches.push(range)
    }
    text = ''
    chunks.length = 0
  }
  function visit(element: Element) {
    for (const node of element.childNodes) {
      if (node.nodeType === Node.TEXT_NODE && node.nodeValue) {
        chunks.push({node, start: text.length})
        text += node.nodeValue
      } else if (isElement(node)) {
        if (node.matches(excluded)) {flush(); continue}
        const block = node.matches(boundary)
        if (block) {flush()}
        visit(node)
        if (block) {flush()}
      }
    }
  }
  for (const row of root.querySelectorAll(searchable)) {
    if (row.closest(excluded) || row.parentElement?.closest(searchable)) {continue}
    const cached = rows?.get(row)
    if (cached) {
      for (const range of cached) {matches.push(range)}
      continue
    }
    const start = matches.length
    visit(row)
    flush()
    rows?.set(row, matches.slice(start))
  }
  return matches
}

export function FindBar({ scroll, revision, onScan, loading, onClose }: {
  scroll: RefObject<HTMLDivElement>; revision: number; onScan: (scan: boolean) => void; loading: boolean; onClose: () => void
}) {
  const [term, setTerm] = useState('')
  const [matches, setMatches] = useState<Array<Range>>([])
  const [index, setIndex] = useState(0)
  // Unlike Range, these offsets survive a text-node replacement in place.
  const active = useRef<{node:Node; offset:number}>()
  const previous = useRef('')
  function jump(direction: number) {
    if (matches.length) {setIndex(i => (i + direction + matches.length) % matches.length)}
  }
  useEffect(() => {
    const q = term.trim()
    const root = scroll.current
    const rows = new WeakMap<Element, Array<Range>>()
    let timer: number | undefined
    function scan() {
      timer = undefined
      onScan(!!q)
      const found = root ? findText(root, q, rows) : []
      if (highlights && Marker && found.length) {highlights.set('chat-match', new Marker(...found.slice(0, 10_000)))}
      else {highlights?.delete('chat-match')}
      const old = active.current
      const keepSelection = old && previous.current === q
      const same = keepSelection ? found.findIndex(range =>
        range.startContainer === old.node && range.startOffset === old.offset) : -1
      setIndex(i => same >= 0 ? same : keepSelection ? Math.min(i, Math.max(0, found.length - 1)) : 0)
      previous.current = q
      setMatches(found)
    }
    const schedule = () => {timer ??= window.setTimeout(scan, 100)}
    const observer = new MutationObserver(changes => {
      for (const change of changes) {
        const target = isElement(change.target) ? change.target : change.target.parentElement
        const row = target?.closest(searchable)
        if (row) {rows.delete(row); schedule()}
        else if (change.type === 'attributes' && target?.querySelector(searchable)) {schedule()}
        else if (change.type === 'childList') {
          for (const node of [...change.addedNodes, ...change.removedNodes]) {
            if (!isElement(node)) {continue}
            if (node.matches(searchable)) {rows.delete(node); schedule()}
            for (const element of node.querySelectorAll(searchable)) {rows.delete(element); schedule()}
          }
        }
      }
    })
    if (q && root) {observer.observe(root, {childList: true, subtree: true, characterData: true,
      attributeFilter:['hidden','aria-hidden','open']})}
    schedule()
    return () => { observer.disconnect(); clearTimeout(timer); highlights?.delete('chat-match') }
  }, [scroll, revision, term, onScan])
  useEffect(() => {
    const found = matches[index]
    const old = active.current
    active.current = found && {node:found.startContainer, offset:found.startOffset}
    if (found) {
      if (highlights && Marker) {highlights.set('chat-current', new Marker(found))}
      const target = found.startContainer.parentElement
      const pane = scroll.current
      if (target && pane && (old?.node !== found.startContainer || old.offset !== found.startOffset)) {
        const bounds = pane.getBoundingClientRect()
        const position = target.getBoundingClientRect()
        pane.scrollBy({top: position.top - bounds.top - (pane.clientHeight - position.height) / 2})
      }
    }
    return () => { highlights?.delete('chat-current') }
  }, [matches, index, scroll])
  return <div className="ch-find" aria-busy={loading}>
    {loading ? <AnimalLoader size="icon"/> : <Icon name="search" />}
    <input autoFocus type="text" placeholder="Find in this chat" aria-label="Find in this chat"
      value={term} onChange={e => setTerm(e.target.value)} onKeyDown={e => {
        if (e.key === 'Enter') { e.preventDefault(); jump(e.shiftKey ? -1 : 1) }
        if (e.key === 'Escape') { e.preventDefault(); onClose() }
      }} />
    <span className="ch-find__n tnum">{term && (matches.length ? (index + 1) + ' / ' + matches.length : '0')}</span>
    <button type="button" className="ib xs" data-act="find-prev" aria-label="Previous" onClick={() => jump(-1)}><Icon name="chevron-down" /></button>
    <button type="button" className="ib xs" aria-label="Next" onClick={() => jump(1)}><Icon name="chevron-down" /></button>
    <button type="button" className="ib xs" aria-label="Close find" onClick={onClose}><Icon name="x" /></button>
  </div>
}
