import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { go as openRoute, Icon } from '../core'
import { grouping } from './atlas'
import type { Atlas } from './atlas'
import type { SheetNode } from './data'

interface Section { name: string; folder: string; pages: Array<SheetNode> }
interface Props {
  atlas: Atlas
  id: string
  /** Pages the reader came through, the first one first. */
  trail: ReadonlyArray<string>
  picked: ReadonlySet<string>
  go: (id: string) => void
  pick: (ids: Array<string>) => void
  map: () => void
}

const ROW = 30, HEAD = 30, GAP = 18, TOP = 74, EDGES = 130
const STEPS = 5

/** Everything the rows ask about the graph, without walking all of its lines for each of them. */
function lookup({ graph, whole, kind }: Atlas) {
  const near = new Map(graph.nodes.map(node => [node.id, new Set<string>()]))
  for (const { source, target } of graph.edges) {near.get(source)?.add(target); near.get(target)?.add(source)}
  const { of, name } = grouping(graph, kind), folders = new Map(graph.folders.map(folder => [folder.id, folder.name]))
  return {
    near, nodes: new Map(graph.nodes.map(node => [node.id, node])),
    theme: (node: SheetNode) => name(of(node)),
    /** Inside one folder its name says nothing. */
    folder: (node: SheetNode) => whole ? node.folder_ids.flatMap(id => folders.get(id) ?? []).join(', ') || 'No folder' : '',
  }
}
type Lookup = ReturnType<typeof lookup>

function sectionsOf(look: Lookup, id: string, other: string) {
  const sections = new Map<string, Section>()
  for (const near of look.near.get(id) ?? []) {
    const page = look.nodes.get(near)
    if (!page) {continue}
    const name = look.theme(page), folder = look.folder(page), key = folder + '/' + name
    const section = sections.get(key) ?? { name, folder, pages: [] }
    section.pages.push(page)
    sections.set(key, section)
  }
  const sorted = [...sections.values()].sort((a, b) => b.pages.length - a.pages.length)
  const lonely = sorted.filter(({ pages }) => pages.length === 1)
  // Lonely pages share one heading instead of having one each.
  const all = lonely.length > 2 ? [...sorted.filter(({ pages }) => pages.length > 1), { name: other, folder: '', pages: lonely.flatMap(({ pages }) => pages) }] : sorted
  return all.map(section => ({ ...section, key: section.folder + '/' + section.name, pages: section.pages.sort((a, b) => b.degree - a.degree) }))
}

interface Column { side: 'left' | 'right'; height: number }

/** Two columns of sections, each with as many rows as the window has room for. */
function planOf(sections: ReturnType<typeof sectionsOf>, height: number, open: string) {
  const room = height - EDGES
  for (let most = 12; ; most--) {
    const columns: [Column, Column] = [{ side: 'left', height: 0 }, { side: 'right', height: 0 }]
    const items = sections.map(section => {
      const total = section.pages.length, rows = section.key === open || total <= most + 1 ? total : most
      const column = columns[0].height <= columns[1].height ? columns[0] : columns[1], top = column.height
      column.height += HEAD + rows * ROW + (rows < total ? ROW - 4 : 0) + GAP
      return { ...section, rows, column, top }
    })
    const longest = Math.max(...columns.map(column => column.height))
    if (longest - GAP > room && most > 2) {continue}
    const tall = Math.max(room, longest)
    return {
      height: Math.max(height, tall + EDGES), middle: Math.min(height, tall + EDGES) / 2 + 20,
      items: items.map(({ column, top, ...item }) => ({ ...item, side: column.side, top: TOP + top + Math.max(0, (tall - column.height + GAP) / 2) })),
    }
  }
}

/** One page in the middle and everything it is linked to around it, by theme. Each page gets its own `key`. */
export function Around({ atlas, id, trail, picked, go, pick, map }: Props) {
  const host = useRef<HTMLDivElement>(null)
  const [size, measure] = useState({ w: 1100, h: 780 })
  const [open, expand] = useState('')
  const [over, hover] = useState('')
  useLayoutEffect(() => {
    const element = host.current
    if (!element) {return}
    const read = () => measure({ w: element.clientWidth, h: element.clientHeight })
    const watch = new ResizeObserver(read)
    watch.observe(element)
    read()
    return () => watch.disconnect()
  }, [])
  // The row that was clicked is gone. Without focus here Esc would lead nowhere.
  useEffect(() => {if (document.activeElement === document.body) {host.current?.focus({ preventScroll: true })}}, [])

  const look = useMemo(() => lookup(atlas), [atlas]), node = look.nodes.get(id)
  const sections = useMemo(() => sectionsOf(look, id, atlas.kind === 'theme' ? 'Other themes' : 'Other materials'), [look, id, atlas.kind])
  const plan = useMemo(() => planOf(sections, size.h, open), [sections, size.h, open])
  if (!node) {return null}

  const links = look.near.get(id)?.size ?? 0, bright = over ? look.near.get(over) : undefined
  const core = Math.min(230, size.w * 0.22), width = Math.max(110, Math.min(340, (size.w - core) / 2 - 90))
  const left = Math.max(12, (size.w - core) / 2 - width - 96), right = size.w - left - width
  const steps = trail.flatMap(step => look.nodes.get(step) ?? []).slice(-STEPS)
  return <div className="g62-around" ref={host} tabIndex={-1} onKeyDown={event => {
    if (event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing) {return}
    event.preventDefault()
    map()
  }}>
    {!!steps.length && <nav className="g62-trail" aria-label="Pages before this one">{steps.map(step =>
      <button type="button" className="btn ghost sm" key={step.id} onClick={() => go(step.id)}><span className="t">{step.title}</span><Icon name="chevron-right" /></button>)}
    </nav>}
    <div className="g62-plane" style={{ height: plan.height }}>
      <svg aria-hidden="true">{plan.items.map(({ key, side, top, pages }) => {
        const y = top + HEAD / 2, from = side === 'left' ? (size.w - core) / 2 : (size.w + core) / 2, to = side === 'left' ? left + width + 10 : right - 10, bend = (from + to) / 2
        return <path key={key} d={`M${from} ${plan.middle}C${bend} ${plan.middle} ${bend} ${y} ${to} ${y}`} strokeWidth={1 + Math.sqrt(pages.length)} />
      })}</svg>
      <div className="g62-core" style={{ width: core, left: (size.w - core) / 2, top: plan.middle }}>
        <h2>{node.title}</h2>
        <p>{[look.theme(node), look.folder(node)].filter(Boolean).join(' · ')}</p>
        <p>{links} {links === 1 ? 'link' : 'links'}</p>
        <div>
          <button type="button" className="btn fill sm" onClick={() => openRoute('wiki', { p: id })}>Open page</button>
          <button type="button" className="btn ghost sm" onClick={map}>On the map</button>
        </div>
      </div>
      {plan.items.map(({ key, name, folder, pages, rows, side, top }) => <section key={key} aria-label={[name, folder].filter(Boolean).join(', ')}
        style={{ left: side === 'left' ? left : right, top, width }}>
        <h3><b>{name}</b>{folder && <span>{folder}</span>}<small>{pages.length}</small></h3>
        {pages.slice(0, rows).map(page => <button type="button" className="g62-row" key={page.id} data-page={page.id}
          data-off={!!bright && page.id !== over && !bright.has(page.id)} aria-pressed={picked.has(page.id)}
          onMouseEnter={() => hover(page.id)} onMouseLeave={() => hover('')}
          onClick={event => {if (event.metaKey || event.shiftKey) {pick([page.id])} else {go(page.id)}}}>
          <i className={page.kind === 'concept' ? 'g54-dot' : 'g54-dot m'} /><span className="t">{page.title}</span><small>{page.degree}</small>
        </button>)}
        {rows < pages.length && <button type="button" className="b54-more" onClick={() => expand(key)}>{pages.length - rows} more</button>}
      </section>)}
    </div>
  </div>
}
