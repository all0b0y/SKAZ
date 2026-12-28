import { WORD, WorkMark } from './reference'
import { AnimalLoader } from '../shared/AnimalLoader'
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { bbList, get, go, Icon, invalidate, Popover, report, SelectionBar, Side, Titlebar, useData, useFinder, useLook } from '../core'
import type { KbArchivedChats, KbChatSummary } from '../types'
import { archiveConversation, chatTitle, copy, day, exportConversation } from './model'
import type { Entry } from './model'
import { ChangeDialog } from './dialogs'
import { OpenFolder } from '../shell/OpenFolder'
import { libraryKey } from '../shared/library'

const PAGE = 36
/** Chats the panel shows before the whole history is asked for. */
const RECENT = 8
let showsAll = false
type Cursor = { offset: number | null; legacy: KbChatSummary | null | undefined; archive: number | null }
type Page = { rows: Array<Entry>; next: Cursor | null; bound: Set<string>; warning?: Error }
const start: Cursor = { offset: 0, legacy: undefined, archive: PAGE }

// Scrolling retains the loaded prefix for rendering. Select All collects the
// remaining summaries separately, using the existing BB and local API limits.
export async function loadPage(search: string, previous?: Page, collect = false): Promise<Page> {
  const pos = previous?.next ?? start
  const prefix = collect ? [] : previous?.rows ?? []
  if (pos.offset === null && pos.legacy === null && pos.archive !== null) {
    // The archive takes a prefix only. Grow it geometrically when collecting
    // all entries and avoid adding earlier archived rows again on scroll.
    const limit = collect ? Math.max(500, pos.archive) : pos.archive
    const { chats } = await get<KbArchivedChats>('/kb/chats/archived', { limit })
    const bound = previous?.bound ?? new Set<string>()
    const rows = chats.slice(collect ? 0 : limit - PAGE).filter(c => !bound.has(c.id))
      .map(c => ({ ...c, title: chatTitle(c.title), archived: true, legacy: true }))
    return { rows: [...prefix, ...rows], bound, warning: previous?.warning,
      next: chats.length === limit ? { ...pos, archive: collect ? limit * 2 : limit + PAGE } : null }
  }
  const localLimit = collect ? 500 : PAGE
  let warning = previous?.warning
  const [bb, local] = await Promise.all([
    pos.offset === null ? null : bbList({ offset: pos.offset, limit: collect ? 100 : PAGE, includeArchived: true, search: search || undefined })
      .catch((error: unknown) => { warning = error instanceof Error ? error : new Error('Can’t load agent chats.'); return null }),
    pos.legacy === null ? [] : get<Array<KbChatSummary>>('/kb/chats', {
      q: search || undefined, legacy_only: true, limit: localLimit, paged: true,
      after_key: pos.legacy?.updated_at, after_id: pos.legacy?.id,
    }).catch((error: unknown) => { warning = error instanceof Error ? error : new Error('Can’t load saved chats.'); return [] }),
  ])
  if (bb?.incompleteSearch) {warning = new Error('Search is incomplete. Some matches may be missing.')}
  const bound = new Set([...(previous?.bound ?? []), ...(bb?.boundChatIds ?? [])])
  const rows = [...prefix,
    ...local.filter(c => !bound.has(c.id)).map(c => ({ ...c, title: chatTitle(c.title), legacy: true })),
    ...(bb?.chats ?? []).map(c => ({ ...c, title: chatTitle(c.title) }))]
  if (!warning && bb && !bb.chats.length && ((pos.offset ?? 0) > 0 || bb.total > 0)) {warning = new Error('The chat list changed. Reload and try again.')}
  const received = (pos.offset ?? 0) + (bb?.chats.length ?? 0)
  const offset = bb && bb.chats.length && received < bb.total ? received : null
  const legacy = local.length === localLimit ? local.at(-1) : null
  const archive = search ? null : pos.archive
  return { rows, bound, warning, next: offset === null && legacy === null && archive === null ? null : { offset, legacy, archive } }
}

function useCatalog(query: string) {
  const loaded = useRef({query,count:0})
  const { data: first, error, reload } = useData('chats:catalog:' + query, async () => {
    let page = await loadPage(query)
    // Rebuild the loaded prefix with fresh cursors, including moved/deleted rows.
    while (page.next && !page.warning && loaded.current.query === query && page.rows.length < loaded.current.count) {
      page = await loadPage(query,page)
    }
    return page
  })
  const [result, setResult] = useState<{ first: Page; page: Page }>()
  const current = result?.first === first ? result?.page ?? first : first
  useLayoutEffect(() => {loaded.current = {query,count:current?.rows.length ?? 0}},[query,current])
  // The history opens after the list has loaded, so its end can appear at any time.
  const [target, end] = useState<HTMLDivElement | null>(null)
  const [fetching, setFetching] = useState<Page>()
  const [failed, setFailure] = useState<{ page: Page; reason: Error }>()
  const failure = failed && failed.page === current ? failed.reason : undefined
  useEffect(() => {
    if (!target || !first || !current?.next || failure) {return}
    let disposed = false
    const observer = new IntersectionObserver(records => {
      if (!records[0]?.isIntersecting) {return}
      observer.disconnect()
      setFetching(current)
      void loadPage(query, current).then(page => {
        if (!disposed) {setFetching(undefined); setResult({ first, page })}
      }, (error: unknown) => {
        if (!disposed) { setFetching(undefined); setFailure({ page: current, reason: error instanceof Error ? error : new Error('Can’t load chats.') }) }
      })
    }, { root: target.parentElement, rootMargin: '200px' })
    observer.observe(target)
    return () => { disposed = true; observer.disconnect() }
  }, [target, first, current, query, failure])
  return { first, end, page: current, loadingMore: !!current && fetching === current,
    error: error ?? failure ?? current?.warning, reload: () => { setFailure(undefined); reload() } }
}

function ordered(entries: Map<string, Entry>, query: string, current?: Entry) {
  if (current && (!query || entries.has(current.id))) {entries.set(current.id, current)}
  return [...entries.values()].sort((a, b) => Number(!!a.archived) - Number(!!b.archived)
    || Date.parse(b.updated_at) - Date.parse(a.updated_at))
}

async function collectAll(query: string, page: Page, current: Entry | undefined, signal: AbortSignal) {
  const entries = new Map(page.rows.map(row => [row.id, row]))
  let batch = page
  while (batch.next) {
    signal.throwIfAborted()
    const archivePrefix = batch.next.offset === null && batch.next.legacy === null
    batch = await loadPage(query, batch, true)
    signal.throwIfAborted()
    if (batch.warning) {throw batch.warning}
    for (const row of batch.rows) {
      if (!archivePrefix && entries.has(row.id)) {throw new Error('The chat list changed. Reload and try again.')}
      entries.set(row.id, row)
    }
  }
  return new Map(ordered(entries, query, current).map(row => [row.id, row]))
}

async function copyChats(rows: Array<Entry>) {
  const content: Array<string> = []
  let length = 0
  for (let i = 0; i < rows.length; i += 4) {
    const items = await Promise.all(rows.slice(i, i + 4).map(row => exportConversation(row, 'markdown')))
    for (const item of items) {
      length += item.content.length + (content.length ? 2 : 0)
      // Same character limit as paperCopy in the desktop process.
      if (length > 4_194_304) {throw new Error('Too much text for the clipboard. Select fewer chats.')}
      content.push(item.content)
    }
  }
  await copy(content.join('\n\n'))
}

/** The newest chats, with the open one among them however old it is. */
function recent(rows: Array<Entry>, current?: Entry) {
  const list = rows.filter(row => !row.archived).slice(0, RECENT)
  if (!current || list.some(row => row.id === current.id)) {return list}
  return [...list.slice(0, RECENT - 1), current]
}

const openChat = (c: string) => go('chats', { c })
const storageKey = 'paper.openChatIds'
let tabs: Array<string> | undefined
let tabsKey = storageKey
const names = new Map<string, string>()
let updateTabs: ((ids: Array<string>) => void) | undefined

// Delivery can finish after navigating away. Keep the original position, but
// never reopen a tab the user already closed or change their current route.
export function replaceEditedTab(previous: string, next: string) {
  if (!tabs?.includes(previous) || previous === next) {return}
  const title = names.get(previous)
  if (title && !names.has(next)) {names.set(next, title)}
  names.delete(previous)
  tabs = tabs.filter(key => key !== next).map(key => key === previous ? next : key)
  updateTabs?.(tabs)
  try {
    if (localStorage.getItem(tabsKey) !== null) {localStorage.setItem(tabsKey, JSON.stringify(tabs))}
  } catch { /* Keep this window’s tabs in memory. */ }
}

function initialTabs(restore: boolean) {
  // Each library has its own tabs: a chat of another one can't be read here.
  const key = libraryKey(storageKey)
  if (tabs && key === tabsKey) {return tabs}
  try {
    const ids: unknown = restore ? JSON.parse(localStorage.getItem(key) ?? '[]') : []
    if (Array.isArray(ids)) {return ids.filter((id): id is string => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id)).slice(-40)}
  } catch { /* Storage can be unavailable in private windows. */ }
  return []
}

function MoreTabs({ hidden, anchor, close }: { hidden: Array<string>; anchor: HTMLElement; close: () => void }) {
  // Restored IDs can exceed the first 36 summaries. Fetch only for an open menu.
  const missing = hidden.some(key => !names.has(key))
  const { data } = useData(missing ? 'chats:tabs:next' : null,
    () => bbList({ offset: PAGE, limit: 100, includeArchived: true }), true)
  const titles = new Map(data?.chats.map(row => [row.id, chatTitle(row.title)]))
  return <Popover anchor={anchor} align="end" role="menu" label="More tabs" className="t54-tab-list" onClose={close}>
    {hidden.map((key, index) => <button type="button" role="menuitem" className="mi" key={key} autoFocus={index === 0}
      onClick={() => { close(); openChat(key) }} onKeyDown={e => {
        if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') {return}
        e.preventDefault()
        const items = e.currentTarget.parentElement?.querySelectorAll('button')
        items?.[(index + (e.key === 'ArrowDown' ? 1 : -1) + hidden.length) % hidden.length]?.focus()
      }}>
      <span className="t">{names.get(key) ?? titles.get(key) ?? 'Chat ' + (index + 1)}</span>
    </button>)}
  </Popover>
}

function Tabs({ current, rows, bound }: { current?: Entry; rows: Array<Entry>; bound?: Set<string> }) {
  const { restore } = useLook()
  const [opened, setOpened] = useState<Array<string>>(() => initialTabs(restore))
  const strip = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(0)
  const [menu, setMenu] = useState<HTMLElement | null>(null)
  const [replacing, setReplacing] = useState<{chatId: string; nextChatId: string}>()
  // Route changes and the new snapshot can be a render apart. Do not append
  // the old row again while the continuation is taking its place.
  const id = replacing && current?.id === replacing.chatId ? replacing.nextChatId : current?.id
  if (replacing && current?.id !== replacing.chatId) {setReplacing(undefined)}
  if (id && !opened.includes(id)) { setOpened([...opened, id]) }
  useLayoutEffect(() => {
    const row = strip.current
    if (!row) {return}
    const measure = () => setWidth(row.clientWidth)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(row)
    return () => observer.disconnect()
  }, [])
  useLayoutEffect(() => {
    tabs = opened
    tabsKey = libraryKey(storageKey)
    updateTabs = setOpened
    for (const key of names.keys()) {if (!opened.includes(key)) {names.delete(key)}}
    try {
      if (restore) {localStorage.setItem(tabsKey, JSON.stringify(opened))}
      else {localStorage.removeItem(tabsKey)}
    } catch { /* Keep this window’s tabs in memory. */ }
    return () => {updateTabs = undefined}
  }, [opened, restore])
  useEffect(() => {
    function discard(e: WindowEventMap['paper:chats-removed']) {
      const removed = e.detail
      setOpened(old => old.filter(key => !removed.includes(key)))
      // A retry can finish after the user has switched chats.
      if (id && removed.includes(id)) {
        setReplacing({chatId:id, nextChatId:''})
        go('chats')
      }
    }
    window.addEventListener('paper:chats-removed', discard)
    function continuation({detail}: WindowEventMap['paper:continuation']) {
      if (id === detail.chatId) {setReplacing(detail)}
      replaceEditedTab(detail.chatId, detail.nextChatId)
    }
    window.addEventListener('paper:continuation', continuation)
    return () => {
      window.removeEventListener('paper:chats-removed', discard)
      window.removeEventListener('paper:continuation', continuation)
    }
  }, [id])
  useEffect(() => {
    if (!current?.chainIds) {return}
    for (const previous of current.chainIds) {if (previous !== current.id) {replaceEditedTab(previous, current.id)}}
  }, [current?.chainIds, current?.id])
  function close(key: string) {
    const left = opened.filter(tab => tab !== key)
    setOpened(left)
    if (key === id) {go('chats', { c: left[Math.max(0, opened.indexOf(key) - 1)] })}
  }
  const byId = new Map(rows.map(row => [row.id, row]))
  if (current) {byId.set(current.id, current)}
  for (const key of opened) {
    const row = byId.get(key)
    if (row) {names.set(key, row.title)}
  }
  const keys = opened.filter(key => names.has(key) || bound?.has(key))
  // A2: each minimum includes the following 2px gap. Reserve the 28px
  // plus and only budget for the more button when tabs would overflow.
  const free = width - 28 - (id ? 148 - 96 : 0)
  const limit = free >= keys.length * 98 ? keys.length : Math.max(1, Math.floor((free - 92) / 98))
  const visible = keys.slice(0, limit)
  if (id && !visible.includes(id)) {visible[limit - 1] = id}
  const hidden = keys.filter(key => !visible.includes(key))
  if (menu && !hidden.length) {setMenu(null)}
  useEffect(() => {
    function switchTab(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing || !(event.metaKey || event.ctrlKey) ||
        event.altKey || event.shiftKey || !/^Digit[1-9]$/.test(event.code) || document.querySelector('.scrim')) {return}
      const key = opened[Number(event.code.at(-1)) - 1]
      if (key) {event.preventDefault(); setMenu(null); openChat(key)}
    }
    document.addEventListener('keydown', switchTab)
    return () => document.removeEventListener('keydown', switchTab)
  }, [opened])
  return <Titlebar><div ref={strip} className="kb-tabs" role="tablist" aria-label="Open chats">
    {visible.map(key => {
      const row = byId.get(key)
      const title = names.get(key) ?? 'Chat'
      return <div className="kb-tab" role="tab" key={key} title={title} aria-label={title} aria-selected={id === key}
        tabIndex={0} onClick={() => openChat(key)} onKeyDown={e => {
          if (e.target !== e.currentTarget) {return}
          if (e.key === 'Enter' || e.key === ' ') {e.preventDefault(); openChat(key)}
          if (e.key === 'Delete') {e.preventDefault(); close(key)}
        }}
        onAuxClick={e => { if (e.button === 1) {close(key)} }}>
        {row?.state === 'answering' && <i className="wait" />}<span className="t">{title}</span>
        <button type="button" className="x" aria-label={'Close ' + title} onClick={e => { e.stopPropagation(); close(key) }}>
          <Icon name="x" />
        </button>
      </div>
    })}
    {!!hidden.length && <button type="button" className="t54-more" aria-haspopup="menu" aria-expanded={!!menu}
      aria-label={hidden.length + ' more tabs'} onClick={e => setMenu(menu ? null : e.currentTarget)}>
      {hidden.length} more<Icon name="chevron-down" />
    </button>}
    <button type="button" className="ib sm" data-tip="New chat" data-tip-pos="below" aria-label="New chat" onClick={() => go('chats')}><Icon name="plus" /></button>
  </div>{menu && <MoreTabs anchor={menu} hidden={hidden} close={() => setMenu(null)} />}</Titlebar>
}

function status(entry: Entry, active: boolean) {
  if (entry.waiting_for_user) {return 'waiting'}
  if (entry.state === 'answering') {return 'answering'}
  return !active && entry.unread ? 'new' : undefined
}

const clock = new Intl.DateTimeFormat('en', { hour: 'numeric', minute: '2-digit', hourCycle: 'h23' })
const month = new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric' })
function shortDate(value: string) {
  const at = new Date(value)
  if (Number.isNaN(+at)) {return ''}
  return (at.toDateString() === new Date().toDateString() ? clock : month).format(at)
}

type Change = { kind: 'rename' | 'delete'; rows: Array<Entry> }
export default function Catalog({ current, routeId = current?.id }: { current?: Entry; routeId?:string }) {
  const [all, setAll] = useState(showsAll)
  const [search, setSearch] = useState('')
  const [query, setQuery] = useState('')
  const field = useRef<HTMLInputElement>(null)
  const [change, setChange] = useState<Change>()
  const [menu, setMenu] = useState<{ row: Entry; anchor: HTMLElement }>()
  const [working, setWorking] = useState(false)
  useEffect(() => {
    const timer = window.setTimeout(() => setQuery(search.trim()), 125)
    return () => window.clearTimeout(timer)
  }, [search])
  const { first, page, end, loadingMore, error, reload } = useCatalog(query)
  const history = useMemo(() => ordered(new Map(page?.rows.map(row => [row.id, row])), query, current), [page, current, query])
  const rows = useMemo(() => all ? history : recent(history, current), [all, history, current])
  const ids = useMemo(() => rows.map(row => row.id), [rows])
  const stale = query !== search.trim()
  const finder = useFinder<Entry>({
    ids, onOpen: openChat,
    all: { scope: query, revision: first, retainVisible: true, load: !all ? undefined : page?.next || error || !page || stale ? async signal => {
      if (error) {throw error}
      if (!page || stale) {throw new Error('Wait for the chat list to load.')}
      return collectAll(query, page, current, signal)
    } : undefined },
    onRename: id => ask('rename', choose(new Set([id]))),
    onDelete: keys => ask('delete', choose(new Set(keys))),
    onCopy: keys => {
      const entries = choose(new Set(keys))
      if (working || !entries.length) {return}
      setWorking(true)
      void copyChats(entries).catch(report).finally(() => setWorking(false))
    },
    onContext: (id, e) => {
      const row = rows.find(c => c.id === id)
      if (row) {setMenu({ row, anchor: e.currentTarget })}
    },
  })
  // The sidebar survives navigation. Close its transient controls against the
  // route immediately, even while the previous snapshot is still displayed.
  const [activeRoute, setActiveRoute] = useState(routeId)
  if (routeId !== activeRoute) {
    setActiveRoute(routeId)
    setMenu(undefined)
    setChange(undefined)
  }
  const clearSelection = finder.clear
  useLayoutEffect(() => clearSelection(), [routeId, clearSelection])
  function choose(keys: ReadonlySet<string>): Array<Entry> {
    if (!keys.size || stale) {return []}
    const candidates = finder.records ? [...finder.records.values()] : rows
    const items = candidates.filter(row => keys.has(row.id))
    return items.length === keys.size ? items : []
  }
  const selected = choose(finder.selected)
  const targets = menu ? finder.selected.has(menu.row.id) ? selected : [menu.row] : selected
  const restore = !!targets.length && targets.every(row => row.archived)
  function ready(entries: Array<Entry>) {
    if (working || stale || !entries.length) {return false}
    if (entries.some(row => !row.archived && (row.state === 'answering' || row.waiting_for_user))) {
      report('Stop active chats or remove them from the selection first.')
      return false
    }
    return true
  }
  function ask(kind: Change['kind'], entries: Array<Entry>) {
    setMenu(undefined)
    if (kind === 'rename' && (entries.length !== 1 || entries[0]?.archived || stale)) {return}
    if (!working && entries.length && (kind === 'rename' || ready(entries))) {setChange({ kind, rows: entries })}
  }
  async function archive() {
    setMenu(undefined)
    if (!ready(targets)) {return}
    const pending = targets.filter(row => !!row.archived === restore)
    let completed = 0
    setWorking(true)
    try {
      for (const row of pending) {
        await archiveConversation(row, restore)
        completed++
      }
    } catch (error) {
      const detail = error instanceof Error ? ' ' + error.message : ''
      report((restore ? 'Restore' : 'Archive') + ' stopped after ' + completed + ' of ' + pending.length + ' chats.' + detail)
    } finally {
      setWorking(false)
      finder.clear()
      invalidate('chats')
    }
  }
  function actions(context: boolean) {
    const cls = context ? 'mi' : 'btn ghost sm'
    return <>
      {targets.length === 1 && !targets[0]?.archived && <button type="button" className={cls} disabled={working} onClick={() => ask('rename', targets)}><Icon name="pencil" />Rename</button>}
      <button type="button" className={cls} disabled={working} onClick={() => void archive()}>
        <Icon name={restore ? 'archive-restore' : 'archive'} />{restore ? 'Restore' : 'Archive'}
      </button>
      <button type="button" className={cls + ' danger'} disabled={working} onClick={() => ask('delete', targets)}><Icon name="trash-2" />Delete permanently</button>
    </>
  }
  const groups = rows.map(row => row.archived ? 'Archived' : day(row.updated_at))
  function show(next: boolean) {
    showsAll = next
    finder.clear()
    setSearch('')
    setQuery('')
    setAll(next)
  }
  // Opening the history is a way to find a chat, so its field takes the focus.
  const shown = useRef(all)
  useEffect(() => {
    if (all && !shown.current) {field.current?.focus({ preventScroll: true })}
    shown.current = all
  }, [all])
  return <>
    <Tabs current={current} rows={history} bound={page?.bound} />
    <Side>
      {all && <div className="sd-back">
        <button type="button" className="ib sm" aria-label="Recent chats" title="Back to recent chats" onClick={() => show(false)}><Icon name="arrow-left" /></button>
        <label className="field sd-search"><Icon name="search" /><input ref={field} type="search" placeholder="Search chats" aria-label="Search chats"
          value={search} maxLength={300} onChange={e => { finder.clear(); setSearch(e.target.value) }} /></label>
      </div>}
      <div className="sd-list" key={(all ? 'all/' : 'recent/') + query}>
        {!all && <><OpenFolder />
          <div className="sd-group">Chats
            <button type="button" className="ib" aria-label="All chats" title="All chats and search" onClick={() => show(true)}><Icon name="history" /></button>
          </div></>}
        {!page && !error && !rows.length && (!routeId || query) &&
          <AnimalLoader size="panel" label={query ? 'Searching chats…' : 'Loading chats…'}/>}
        {error && <div role="alert" className="sd-foot">{error.message} <button type="button" className="btn line sm" onClick={reload}>Retry</button></div>}
        {rows.map((row, i) => {
          const label = groups[i]
          const header = all && groups[i - 1] !== label
          const active = row.id === current?.id
          const state = status(row, active)
          const handlers = finder.row(row.id)
          return <Fragment key={row.id}>
            {header && <div className="sd-group">{label}</div>}
            <button type="button" {...handlers} className="sd-row" aria-current={active || undefined} data-st53={state} data-chat-id={row.id}
              onKeyDown={event => {
                if (event.defaultPrevented || event.nativeEvent.isComposing) {return}
                // Let the open rename bar handle Escape before Finder clears
                // just the selection and consumes the event.
                if (change?.kind === 'rename' && event.key === 'Escape') {return}
                if (event.key === 'Enter' && !finder.isPending()) {
                  event.preventDefault()
                  event.stopPropagation()
                  if (!event.repeat) {
                    finder.clear()
                    openChat(row.id)
                  }
                } else {handlers.onKeyDown?.(event)}
              }}>
              {state === 'waiting' || (state === 'answering' && !active) ? <WorkMark small waiting={state === 'waiting'} />
                : <Icon name="message-circle" />}
              <span className="t">{row.title}</span>
              {state ? <span className="n">{WORD[state]}</span> : !all && <span className="n">{shortDate(row.updated_at)}</span>}
              {row.archived && <span className="n">archived</span>}
            </button>
          </Fragment>
        })}
        {all && page?.next && <div style={{ height: 1 }} ref={end} />}
        {loadingMore && <div className="sd-foot" role="status"><AnimalLoader size="inline"/> Loading more…</div>}
        {!error && page && !page.next && !rows.length && <div className="sd-foot">{all ? 'No chats match.' : 'No chats yet.'}</div>}
      </div>
    </Side>
    {menu && <Popover anchor={menu.anchor} onClose={() => setMenu(undefined)}><div role="menu">{actions(true)}</div></Popover>}
    <SelectionBar count={selected.length} onClose={finder.clear}>{actions(false)}</SelectionBar>
    {change && <ChangeDialog key={change.kind + '/' + change.rows[0]?.id} {...change} onRemoved={finder.clear}
      onClose={() => { if (change.kind === 'rename') {finder.clear()} setChange(undefined) }} />}
  </>
}
