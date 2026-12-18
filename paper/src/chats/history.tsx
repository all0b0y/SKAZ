import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { Icon, useLook } from '../core'
import type { BbChatCursor, BbChatMessage } from '../types'
import { chatRequest, mergePages } from './model';
import type { Conversation } from './model';

type Previous = { messages: Array<BbChatMessage>; cursor: BbChatCursor | null }

export function useHistory(conversation: Conversation, scan: boolean) {
  const { chat, older, source } = conversation
  const screen = useRef<HTMLDivElement>(null)
  const scroll = useRef<HTMLDivElement>(null)
  const [previous, setPrevious] = useState<Previous>()
  const [localLimit, setLocalLimit] = useState(40)
  const [failure, setFailure] = useState<string>()
  const pending = useRef(false)
  const alive = useRef(true)
  const anchor = useRef<{ element: HTMLElement; top: number }>()
  const cursor = previous ? previous.cursor : older
  const local = source === 'archive'
  const hasOlder = local ? chat.messages.length > localLimit : !!cursor
  const messages = useMemo(() => local ? chat.messages.slice(-localLimit) : mergePages(previous?.messages ?? [], chat.messages),
    [chat.messages, previous, local, localLimit])
  // A new send advances BB's trailing page. Keep rows which just crossed
  // its boundary so reading back never develops a gap between cursors.
  const tail = useRef(conversation)
  useLayoutEffect(() => {
    const prior = tail.current
    tail.current = conversation
    if (local || prior === conversation || !prior.chat.messages.length) {return}
    const leading = chat.messages[0]?.id
    const shift = prior.chat.messages.findIndex(row => row.id === leading)
    if (shift < 0) {setPrevious(undefined)}
    else if (shift > 0) {setPrevious(old => ({
      messages: mergePages(old?.messages ?? [], prior.chat.messages.slice(0, shift)),
      cursor: old ? old.cursor : prior.older,
    }))}
  }, [conversation, chat.messages, local])
  const sticky = useRef(true)
  const setFollowing = useCallback((value: boolean) => { sticky.current = value }, [])
  const rail = useRef<HTMLDivElement>(null)
  const dock = useRef<HTMLDivElement>(null)
  const scrolling = useRef(0)
  const { motion } = useLook()
  const behavior = motion === 'calm' ? 'auto' : 'smooth'
  const loadMore = useCallback(async (retry = false) => {
    if (!hasOlder || pending.current || (failure && !retry)) {return}
    if (retry) {setFailure(undefined)}
    pending.current = true
    try {
      let page: Previous | undefined
      if (cursor && !local) {
        const reply = await chatRequest({ op: 'snapshot', chatId: chat.id, before: cursor })
        if (reply.kind !== 'snapshot' || reply.chat.id !== chat.id) {throw new Error('Can’t load older messages.')}
        if (reply.older && cursor.anchorId === reply.older.anchorId && cursor.anchorSeq === reply.older.anchorSeq) {
          throw new Error('Couldn’t advance through chat history.')
        }
        page = { messages: reply.chat.messages, cursor: reply.older }
      }
      if (!alive.current) {return}
      const first = scroll.current?.querySelector<HTMLElement>('.turn')
      if (first) {anchor.current = { element: first, top: first.offsetTop }}
      if (page) {
        const earlier = page
        setPrevious(old => ({ ...earlier, messages: mergePages(earlier.messages, old?.messages ?? []) }))
      }
      else {setLocalLimit(n => n + 40)}
    } catch (error) {
      pending.current = false
      if (alive.current) {setFailure(error instanceof Error ? error.message : 'Can’t load older messages.')}
    }
  }, [hasOlder, failure, cursor, local, chat.id])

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
  const last = useRef(0)
  const onScroll = () => {
    const sc = scroll.current
    if (!sc) {return}
    const top = sc.scrollTop
    const delta = top - last.current
    last.current = top
    const view = sc.clientHeight
    const dist = sc.scrollHeight - top - view
    const user = scrolling.current > performance.now()
    const field = dock.current
    if (user) {sticky.current = dist < 48}
    if (user && field?.dataset.compact !== undefined && field.dataset.compact !== String(dist > 160)
      && !(field.contains(document.activeElement) && field.querySelector<HTMLTextAreaElement>('.cmp__field')?.value.trim())) {
      field.dataset.compact = String(dist > 160)
    }
    if (screen.current) {
      if (top < 60 || (user && delta < -3)) {screen.current.dataset.head = 'shown'}
      else if (user && delta > 3 && top > 140) {screen.current.dataset.head = 'hidden'}
      // The first message is the title. The bar names the chat once that message has scrolled away.
      const first = sc.querySelector<HTMLElement>('.msg--user[data-first]')
      const gone = first ? first.getBoundingClientRect().bottom < sc.getBoundingClientRect().top + 56 : top > 0
      screen.current.dataset.title = gone ? 'shown' : 'hidden'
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
    sc.scrollTo({ top: turn ? turn.offsetTop - 70 : sc.scrollHeight, behavior })
    if (turn && turn.offsetTop < 290) {void loadMore()}
  }, [behavior, loadMore])

  return { messages, screen, scroll, rail, dock, jump, onScroll, setFollowing, hasOlder, failure,
    retry: () => void loadMore(true),
    keyScroll: () => { scrolling.current = performance.now() + 850 } }
}

// Highlight ranges without replacing React-owned text nodes, which also
// keeps selection and future incremental updates intact.
const highlights = CSS.highlights
const Marker = window.Highlight
export function FindBar({ scroll, revision, onScan, loading, onClose }: {
  scroll: RefObject<HTMLDivElement>; revision: number; onScan: (scan: boolean) => void; loading: boolean; onClose: () => void
}) {
  const [term, setTerm] = useState('')
  const [matches, setMatches] = useState<Array<Range>>([])
  const [index, setIndex] = useState(0)
  function jump(direction: number) {
    if (matches.length) {setIndex(i => (i + direction + matches.length) % matches.length)}
  }
  useEffect(() => {
    const q = term.trim().toLocaleLowerCase()
    const timer = window.setTimeout(() => {
      onScan(!!q)
      const found: Array<Range> = []
      if (q && scroll.current) {
        for (const element of scroll.current.querySelectorAll('.q, .msg--asst > .kb-md')) {
          const walk = document.createTreeWalker(element, NodeFilter.SHOW_TEXT)
          for (let node = walk.nextNode(); node; node = walk.nextNode()) {
            const text = node.textContent?.toLocaleLowerCase() ?? ''
            for (let i = text.indexOf(q); i !== -1; i = text.indexOf(q, i + q.length)) {
              if (i + q.length > (node.textContent?.length ?? 0)) {break}
              const range = document.createRange()
              range.setStart(node, i)
              range.setEnd(node, i + q.length)
              found.push(range)
            }
          }
        }
        if (highlights && Marker && found.length) {highlights.set('chat-match', new Marker(...found.slice(0, 10_000)))}
      }
      setIndex(0)
      setMatches(found)
    }, 100)
    return () => { clearTimeout(timer); highlights?.delete('chat-match') }
  }, [scroll, revision, term, onScan])
  useEffect(() => {
    const found = matches[index]
    if (found) {
      if (highlights && Marker) {highlights.set('chat-current', new Marker(found))}
      const target = found.startContainer.parentElement
      const pane = scroll.current
      if (target && pane) {
        const bounds = pane.getBoundingClientRect()
        const position = target.getBoundingClientRect()
        pane.scrollBy({top: position.top - bounds.top - (pane.clientHeight - position.height) / 2})
      }
    }
    return () => { highlights?.delete('chat-current') }
  }, [matches, index, scroll])
  return <div className="ch-find">
    <Icon name="search" /><input autoFocus type="text" placeholder="Find in this chat" aria-label="Find in this chat"
      value={term} onChange={e => setTerm(e.target.value)} onKeyDown={e => {
        if (e.key === 'Enter') { e.preventDefault(); jump(e.shiftKey ? -1 : 1) }
        if (e.key === 'Escape') { e.preventDefault(); onClose() }
      }} />
    <span className="ch-find__n tnum">{term && (matches.length ? (index + 1) + ' / ' + matches.length : '0')}{loading && ' …'}</span>
    <button type="button" className="ib xs" data-act="find-prev" aria-label="Previous" onClick={() => jump(-1)}><Icon name="chevron-down" /></button>
    <button type="button" className="ib xs" aria-label="Next" onClick={() => jump(1)}><Icon name="chevron-down" /></button>
    <button type="button" className="ib xs" aria-label="Close find" onClick={onClose}><Icon name="x" /></button>
  </div>
}
