import { Fragment, useLayoutEffect, useRef, useState } from 'react';
import type { RefObject, ReactNode } from 'react';
import { AnimalLoader } from '../shared/AnimalLoader'
import { get, Popover, useData } from '../core'
import { KeyHint } from './KeyHint'
import type { Material, Page } from '../materials/catalog'
import type { CatalogItem } from '../wiki/data'
import type { KbMaterialSummary } from '../types'
import { scopeNames, scopes, usePause, useSuggestions } from './references';
import type { Item, Token } from './references';

import { fitMirror, fuzzy, TYPE_WORD } from './reference.js'

export function Mirror({ field, tokens, text, at, setAnchor }: {
  field: RefObject<HTMLTextAreaElement>, tokens: Array<Token>, text: string, at?: number, setAnchor: (node: HTMLElement | null) => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const input = field.current, mir = ref.current
    if (!input || !mir) {return}
    const scroll = () => { mir.scrollTop = input.scrollTop }
    const fit = () => {
      fitMirror(input,mir)
      scroll()
    }
    fit()
    input.addEventListener('scroll', scroll)
    const ro = new ResizeObserver(fit)
    ro.observe(input)
    if (input.parentElement) {ro.observe(input.parentElement)}
    return () => { ro.disconnect(); input.removeEventListener('scroll', scroll) }
  }, [field])
  const parts: Array<ReactNode> = []
  let offset = 0
  function plain(end: number) {
    if (at !== undefined && at >= offset && at < end) {
      parts.push(text.slice(offset, at), <span className="m50-c" key="caret" ref={setAnchor}>{'\u200b'}</span>, text.slice(at, end))
    } else {parts.push(text.slice(offset, end))}
  }
  for (const token of tokens) {
    plain(token.start)
    parts.push(<mark key={token.start} data-start={token.start} className="m50-tok" data-type={token.item.type}>{token.label}</mark>)
    offset = token.start + token.label.length
  }
  plain(text.length)
  return <div ref={ref} className="m50-mirror" aria-hidden="true">{parts}{'\u200b'}</div>
}

function mark(title: string, q: string) {
  const positions = fuzzy(q, title)?.at
  if (!positions?.length) {return title}
  const parts: Array<ReactNode> = []
  let pos = 0
  for (let i=0; i<positions.length;) {
    const start = positions[i++]
    if (start === undefined) {break}
    let end = start+1
    while (positions[i] === end) {end++;i++}
    parts.push(title.slice(pos,start), <u key={start}>{title.slice(start,end)}</u>)
    pos = end
  }
  return <>{parts}{title.slice(pos)}</>
}

function Preview({ item }: {item?: Item}) {
  const id = usePause(item?.id ?? null, 130)
  const data = useData(!id || !item ? null : 'mentions:preview:' + item.type + ':' + id, async () => {
    if (!id) {return undefined}
    if (item?.type === 'material') {return (await get<Page<Material>>('/kb/paper/materials', {id, limit: 1})).items[0]}
    if (item?.type === 'folder') {return get<Array<KbMaterialSummary>>('/kb/materials', {folder_id: id, limit: 4})}
    if (item?.type === 'wiki') {return (await get<Array<CatalogItem>>('/kb/wiki/paper', {page_id:id,limit:1})).find(x => x.id === id)}
    return undefined
  })
  const value = data.data
  if (!item) {return <p className="m50__pv-none">Nothing to show</p>}
  if (value && !Array.isArray(value) && 'read' in value) {
    const size = value.pages ? value.pages + (value.pages === 1 ? ' page' : ' pages') :
      value.size ? (value.size / 1024 / 1024).toFixed(1) + ' MB' : undefined
    return <>
      <span className="m50__pv-k">{[TYPE_WORD[value.kind] ?? item.word,value.year,size].filter(Boolean).join(' · ')}</span>
      <h4>{item.title}</h4><p className="m50__pv-by">{value.by}</p>
      <div className="m50__pv-read"><span><i style={{width:(value.read ?? 0) + '%'}}/></span>
        <small>{value.read === null ? 'Not opened yet' : Math.round(value.read) + '% read'}</small></div>
      {value.source && <p className="m50__pv-x">{value.source}</p>}
      <p className="m50__pv-f">In {value.wiki} wiki {value.wiki === 1 ? 'page' : 'pages'} · {value.folder_name}</p>
    </>
  }
  return <><span className="m50__pv-k">{item.sub}</span><h4>{item.title}</h4>
    {Array.isArray(value) ? <ul className="m50__pv-l">{value.map(m => <li key={m.id}>{m.title}</li>)}</ul>
      : value && 'summary' in value && <><p className="m50__pv-x">{value.summary}</p><p className="m50__pv-f">{value.sources} sources</p></>}
  </>
}

export function Mentions({ q, anchor, close, pick, field, chatId, chain }: {
  chatId?: string, chain?:ReadonlyArray<string>, q: string, anchor: HTMLElement, close: () => void, pick: (item: Item) => void, field: HTMLTextAreaElement
}) {
  const [scope, setScope] = useState<(typeof scopeNames)[number]>('all')
  const [query, remember] = useState(q)
  const [index, highlight] = useState(0)
  const [limit, setLimit] = useState(12)
  const found = useSuggestions(q,limit,chatId,chain)
  const groups = scope === 'all' ? q
    ? scopeNames.slice(1).map(key => ({ name: scopes[key], items: found.items.filter(x => x.type === key).slice(0, 4) }))
    : [{ name: 'Recent', items: found.items.filter(x => x.type !== 'folder').slice(0,5) },
       { name: 'Folders', items: found.items.filter(x => x.type === 'folder') }]
    : [{ name: scopes[scope], items: found.items.filter(x => x.type === scope) }]
  const rows = groups.flatMap(group => group.items)
  const current = Math.min(index, Math.max(0, rows.length - 1))
  const next = (dir: number) => scopeNames[(scopeNames.indexOf(scope) + dir + scopeNames.length) % scopeNames.length] ?? 'all'
  function select(key: typeof scope) { setScope(key); highlight(0); setLimit(12); field.focus() }
  if (query !== q) {remember(q);highlight(0);setLimit(12)}
  useLayoutEffect(() => {
    const selectKey = (e: KeyboardEvent) => {
      if (e.isComposing || !['ArrowUp','ArrowDown','Enter','Tab','Escape'].includes(e.key)) {return}
      if (!rows.length && !found.loading && (e.key === 'Enter' || e.key === 'Tab')) {close();return}
      e.preventDefault()
      e.stopPropagation()
      if (e.key === 'Escape') {close()}
      else if (e.key === 'Tab') {select(next(e.shiftKey ? -1 : 1))}
      else if (e.key === 'Enter') { const row = rows[current]; if (row) {pick(row)} }
      else if (rows.length) {
        const to = (current + (e.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length
        highlight(to)
        document.getElementById('m50-o-' + to)?.scrollIntoView({block:'nearest'})
      }
    }
    field.setAttribute('aria-controls', 'm50-list')
    if (rows.length) {field.setAttribute('aria-activedescendant', 'm50-o-' + current)}
    field.addEventListener('keydown', selectKey)
    return () => {
      field.removeEventListener('keydown', selectKey)
      field.removeAttribute('aria-activedescendant')
      field.removeAttribute('aria-controls')
    }
  })
  const indexes = new Map(rows.map((item,i) => [item,i]))
  return <Popover anchor={anchor} side="top" className="m50w" onClose={close}>
    <div className="m50" role="dialog" aria-label="Reference" onMouseDown={e => e.preventDefault()}>
      <div className="m50__sc" role="tablist" aria-label="Look in">{scopeNames.map(key =>
        <button type="button" key={key} role="tab" data-act="m50-scope" data-v={key} aria-selected={scope === key} tabIndex={-1}
          onClick={() => select(key)}>{scopes[key]}</button>)}</div>
      <div className="m50__body"><div className="m50__list" role="listbox" aria-label="Results" id="m50-list"
        onScroll={e => {
          const el = e.currentTarget
          if (scope !== 'all' && rows.length === limit && limit < 50 && el.scrollTop + el.clientHeight > el.scrollHeight - 55) {setLimit(limit + Math.min(12,50-limit))}
        }}>
        {groups.map(g => !!g.items.length && <Fragment key={g.name}>
          <div className="m50__g">{g.name}</div>
          {g.items.map(row => {
            const i = indexes.get(row) ?? 0
            return <button type="button" key={row.id} className="m50__o" role="option" id={'m50-o-' + i}
              data-i={i} data-id={row.id} aria-selected={i === current} onPointerMove={() => highlight(i)} onClick={() => pick(row)}>
              <span className="m50__w" data-type={row.type}>{row.word}</span><span className="t">
                <b>{mark(row.title, q)}</b><small>{row.sub}</small></span><KeyHint label="Enter" decorative/></button>
          })}
        </Fragment>)}
        {!rows.length && <p className="m50__none">{found.error?.message ?? (found.loading
          ? <span role="status"><AnimalLoader size="inline"/> Searching…</span> : !q ? 'Nothing here yet' : 'Nothing called «' + q + '». Try fewer letters.')}</p>}
      </div>
      <aside className="m50__pv" aria-live="polite"><Preview item={rows[current]}/></aside></div>
      <div className="m50__foot"><span><KeyHint label="Arrow up"/><KeyHint label="Arrow down"/> choose</span>
        <span><KeyHint label="Enter"/> add to the message</span>
        <span><kbd>Tab</kbd> {scopes[next(1)]}</span><span><kbd>esc</kbd></span></div>
    </div>
  </Popover>
}
