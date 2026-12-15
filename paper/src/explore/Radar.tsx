import { memo, useCallback, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent } from 'react'
import { Dialog, send, useData } from '../core'
import type { KbDatedMaterials, KbDateWindow, KbFinding } from '../types'
import { Publication, PublicationPopover } from './Publication'
import { FindDates } from './FindDates'
import { canCheck, dateLabel, plot } from './positions'
import type { Dot, Work } from './positions'
import './radar.css'

type Props = {
  findings: Array<KbFinding>
  sel?: string
  added: ReadonlySet<string>
  select: (id: string) => void
  dates?: KbDateWindow
}

async function library(dates?: KbDateWindow) {
  const seen = new Set<string>()
  const items = new Map<string, Work>()
  let cursor: string | null = null
  let unknown: number
  do {
    const page: KbDatedMaterials = await send('POST', '/kb/materials/by-publication',
      { dates: { ...dates, unknown: 'separate' }, limit: 100, ...(cursor && { cursor }) })
    unknown = page.unknown_count
    for (const item of [...page.materials, ...page.unknown_date]) {
      items.set(item.material_id, { id: item.material_id, title: item.title, kind: 'lib', createdAt: item.created_at ?? '',
        publication: item.publication, weight: item.wiki_pages })
    }
    cursor = page.next_cursor
    if (cursor && seen.has(cursor)) {throw new Error('Couldn’t load the next page of materials.')}
    if (cursor) {seen.add(cursor)}
  } while (cursor)
  const rows = [...items.values()]
  const now = Date.now()
  const pending = rows.filter(item => canCheck(item.publication, now)).length
  return { rows, stats: { pending, unknown } }
}

const workKey = (item: Work) => item.kind + ':' + item.id
const publicationProps = (item: Work) => ({
  materialId: item.kind === 'lib' ? item.id : undefined,
  findingId: item.kind === 'find' ? item.id : undefined,
  title: item.title, publication: item.publication, createdAt: item.createdAt,
})

function activate(event: KeyboardEvent, action: () => void) {
  if (event.key === ' ' || event.key === 'Enter') {event.preventDefault(); action()}
}

function Shelf({ items, close }: { items: Array<Work>; close: () => void }) {
  const [limit, show] = useState(60)
  return <Dialog title="No date" onClose={close}>
    <ul className="x54-undated">
      {items.slice(0, limit).map(item => <li key={workKey(item)}>
        <Publication {...publicationProps(item)} />
        <span className="t">{item.title}</span>
      </li>)}
      {items.length > limit && <li><button type="button" className="btn ghost sm"
        onClick={() => show(limit + 60)}>{items.length - limit} more</button></li>}
    </ul>
  </Dialog>
}

type DotProps = {
  dots: Array<Dot>
  sel?: string
  hover: (key: string) => void
  pick: (item: Work) => void
}

// Updating the caption should not redraw the library.
const Marks = memo(function Marks({ dots, sel, hover, pick }: DotProps) {
  return <>{dots.map(({ item, x, y, end, shelf }) => {
    const label = item.title + ' · ' + dateLabel(item.publication)
    const key = workKey(item)
    const actions = {
      'data-n': label, 'data-id': item.id, role: 'button', tabIndex: 0, 'aria-label': item.title,
      onPointerOver: () => hover(key), onFocus: () => hover(key),
      onClick: () => pick(item), onKeyDown: (event: KeyboardEvent) => activate(event, () => pick(item)),
    }
    const classes = [item.kind, shelf && 'non', !shelf && item.publication.guess && 'est',
      item.kind === 'find' && sel === item.id && 'on'].filter(Boolean).join(' ')
    return end !== undefined
      ? <line {...actions} key={key} className={'band ' + classes} x1={x} x2={end} y1={y} y2={y}><title>{label}</title></line>
      : <circle {...actions} key={key} className={classes} cx={x.toFixed(1)} cy={y.toFixed(1)} r={item.kind === 'find' ? 6 : 5}>
        <title>{label}</title>
      </circle>
  })}</>
})

const grid = [0.2, 0.5, 0.8].map(weight => {
  const y = 206 - weight * 170
  return <g key={weight}>
    <line className="gr" x1="36" x2="614" y1={y} y2={y} />
    <line className="gr" x1="662" x2="848" y1={y} y2={y} />
  </g>
})

export const Chart = memo(function Chart({ findings, added, sel, select, dates }: Props) {
  const key = 'materials:explore:radar:' + JSON.stringify([dates?.from_date, dates?.to_date])
  const { data, error, reload } = useData(key, () => library(dates))
  const [shelf, showShelf] = useState(false)
  const [hovered, hover] = useState('')
  const [editing, edit] = useState<{item: Work; anchor: HTMLElement}>()
  const caption = useRef<HTMLParagraphElement>(null)
  const pick = useCallback((item: Work) => {
    if (item.kind === 'find') {select(item.id)}
    else if (caption.current) {hover(workKey(item)); edit({ item, anchor: caption.current })}
  }, [select])

  const chart = useMemo(() => {
    const items: Array<Work> = findings.filter(f => !added.has(f.id)).map(f => ({
      id: f.id, kind: 'find', title: f.work.title, publication: f.work.publication, createdAt: f.created_at,
      weight: f.wiki_refs.length,
    }))
    return plot([...(data?.rows ?? []), ...items])
  }, [data, findings, added])
  const active = chart.dots.find(dot => workKey(dot.item) === hovered)?.item
  const unknown = chart.unknown.length
  const open = () => showShelf(true)
  const label = 'No date · ' + unknown

  return <section className="x-chart">
    <div className="x54-c">
      <svg viewBox="0 0 860 244" role="group" aria-label="Your library and the results by year; materials without a date on the right">
        {grid}
        <text x="36" y="12">More of your wiki ↑</text>
        {chart.added && <text x="606" y="12" textAnchor="end">When you added them</text>}
        <line className="ax" x1="36" x2="614" y1="212" y2="212" />
        {!chart.added && <path className="ax" fill="none" d="M96 217l5-10M101 217l5-10" />}
        <line className="ax" x1="662" x2="848" y1="212" y2="212" strokeDasharray="3 4" />
        {chart.ticks.map(tick => <text key={tick.text} x={tick.x} y="231" textAnchor="middle">{tick.text}</text>)}
        <g role={unknown ? 'button' : undefined} aria-label={label} tabIndex={unknown ? 0 : undefined}
          onClick={unknown ? open : undefined} onKeyDown={event => { if (unknown) {activate(event, open)} }}>
          {unknown > 0 && <rect x="662" y={unknown > 60 ? 90 : 214} width="186" height={unknown > 60 ? 150 : 26} fill="transparent" />}
          {unknown > 60 && <text className="total" x="755" y="125" textAnchor="middle">{unknown}</text>}
          <text x="755" y="231" textAnchor="middle">{label}</text>
        </g>
        <Marks dots={chart.dots} sel={sel} hover={hover} pick={pick} />
      </svg>
      <div className="x54-leg">
        <span><i />In your library</span><span><i className="f" />Found, not added</span>
        <span><i className="e" />Date guessed</span><span><i className="n" />No date</span>
      </div>
      <p className="x54-say" ref={caption}>{active ? <>
        <b>{active.title}</b> <span>· {dateLabel(active.publication)} · {active.kind === 'find' ? 'not in your library' : 'in your library'}</span>
      </> : '\u00a0'}</p>
    </div>
    {error && <p role="alert">{error.message} <button type="button" className="lnk" onClick={reload}>Try again</button></p>}
    <FindDates stats={data?.stats} see={open} />
    {shelf && <Shelf items={chart.unknown} close={() => showShelf(false)} />}
    {editing && <PublicationPopover {...publicationProps(editing.item)} anchor={editing.anchor} onClose={() => edit(undefined)} />}
  </section>
})
