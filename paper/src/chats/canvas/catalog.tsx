import { Fragment, useId, useMemo, useState } from 'react'
import type { CSSProperties, KeyboardEvent, ReactNode } from 'react'
import { z } from 'zod'
import { createComponentImplementation } from '@a2ui/react'
import { Catalog } from '@a2ui/web_core'
import { Formatted } from '../../shared/markdown'
import { api, CATALOG_ID } from './schema'
import type { Component, Name } from './schema'

type Build = (id: string, basePath?: string) => ReactNode
type Props<K extends Name> = Omit<Extract<Component, { component: K }>, 'id' | 'component'>
type View<K extends Name> = (input: { props: Props<K>; build: Build }) => ReactNode

const number = new Intl.NumberFormat('ru', { maximumFractionDigits: 4 })
const collator = new Intl.Collator('ru', { numeric: true })
const TOKEN = /⟦[^⟦⟧]*⟧/gu

/** Sources follow the fence; a token the agent left inside is not shown. */
const clean = (value: string) => value.replace(TOKEN, '').replace(/[⟦⟧]/gu, '')
const oneLine = (value: string) => clean(value).replace(/\s+/gu, ' ').trim()
const show = (value: number | null) => value === null ? '—' : number.format(value)

/** A child reference as A2UI resolves it: an id, or an id with a data path. */
function child(build: Build, ref: unknown) {
  if (typeof ref === 'string') {return build(ref)}
  const { id, basePath } = (ref ?? {}) as { id?: string; basePath?: string }
  return typeof id === 'string' ? build(id, basePath) : null
}
const refKey = (ref: unknown, index: number) =>
  typeof ref === 'string' ? ref : (ref as { id?: string } | null)?.id ?? String(index)

function Column({ props, build }: Parameters<View<'Column'>>[0]) {
  return <div className="cv-col">{props.children.map((ref, i) => <div key={refKey(ref, i)}>{child(build, ref)}</div>)}</div>
}

function Row({ props, build }: Parameters<View<'Row'>>[0]) {
  return <div className="cv-row" style={{ '--n': props.children.length } as CSSProperties}>
    {props.children.map((ref, i) => <div key={refKey(ref, i)}>{child(build, ref)}</div>)}
  </div>
}

function Card({ props, build }: Parameters<View<'Card'>>[0]) {
  return <section className="cv-card">
    {props.title && <h5>{oneLine(props.title)}</h5>}
    {child(build, props.child)}
  </section>
}

function Tabs({ props, build }: Parameters<View<'Tabs'>>[0]) {
  const [chosen, choose] = useState(0)
  const base = useId()
  const index = Math.min(chosen, props.tabs.length - 1)
  const tab = props.tabs[index]
  function key(e: KeyboardEvent<HTMLDivElement>) {
    const last = props.tabs.length - 1
    const next = e.key === 'ArrowRight' ? index + 1 : e.key === 'ArrowLeft' ? index - 1
      : e.key === 'Home' ? 0 : e.key === 'End' ? last : undefined
    if (next === undefined) {return}
    e.preventDefault()
    const target = (next + last + 1) % (last + 1)
    choose(target)
    e.currentTarget.querySelectorAll<HTMLButtonElement>('[role=tab]')[target]?.focus()
  }
  return <div className="cv-tabs">
    <div role="tablist" onKeyDown={key}>
      {props.tabs.map((item, i) => <button key={i} type="button" role="tab" id={base + 't' + i}
        aria-selected={i === index} aria-controls={base + 'p'} tabIndex={i === index ? 0 : -1}
        onClick={() => choose(i)}>{oneLine(item.title)}</button>)}
    </div>
    <div role="tabpanel" id={base + 'p'} aria-labelledby={base + 't' + index}>{tab && child(build, tab.child)}</div>
  </div>
}

function Text({ props }: Parameters<View<'Text'>>[0]) {
  const variant = props.variant ?? 'body'
  if (variant === 'body') {return <div className="cv-text"><Formatted text={clean(props.text)} /></div>}
  const text = <Formatted inline text={oneLine(props.text)} />
  return variant === 'title' ? <h4 className="cv-title">{text}</h4>
    : variant === 'subtitle' ? <h5 className="cv-sub">{text}</h5>
      : <p className="cv-cap">{text}</p>
}

function List({ props }: Parameters<View<'List'>>[0]) {
  const items = props.items.map((item, i) => <li key={i}>{oneLine(item)}</li>)
  return props.ordered ? <ol className="cv-list">{items}</ol> : <ul className="cv-list">{items}</ul>
}

type Cell = string | number | null
type Sort = { index: number; ascending: boolean }

/** Rows in the chosen order; empty cells stay last both ways. */
export function sortRows(rows: ReadonlyArray<ReadonlyArray<Cell>>, sort: Sort | undefined) {
  const ordered = rows.map((cells, index) => ({ cells, index }))
  if (!sort) {return ordered}
  const at = (row: ReadonlyArray<Cell>) => row[sort.index] ?? null
  const numeric = rows.every(row => typeof at(row) !== 'string')
  return ordered.sort((a, b) => {
    const x = at(a.cells), y = at(b.cells)
    if (x === null || y === null) {return x === y ? a.index - b.index : x === null ? 1 : -1}
    const order = numeric ? Number(x) - Number(y) : collator.compare(String(x), String(y))
    return (sort.ascending ? order : -order) || a.index - b.index
  })
}

function Table({ props }: Parameters<View<'Table'>>[0]) {
  const [sort, setSort] = useState<Sort>()
  const rows = useMemo(() => sortRows(props.rows, sort), [props.rows, sort])
  const numeric = props.columns.map((_, i) => props.rows.every(row => typeof row[i] !== 'string'))
  return <div className="b54-tw"><table>
    <thead><tr>{props.columns.map((column, index) =>
      <th key={index} scope="col" className={numeric[index] ? 'r' : undefined}
        aria-sort={sort?.index === index ? sort.ascending ? 'ascending' : 'descending' : undefined}>
        <button type="button" onClick={() => setSort(current => ({ index, ascending: current?.index !== index || !current.ascending }))}>
          {oneLine(column)}{sort?.index === index && <span aria-hidden="true" className="cv-sort">{sort.ascending ? '↑' : '↓'}</span>}
        </button>
      </th>)}</tr></thead>
    <tbody>{rows.map(({ cells, index }) => <tr key={index}>
      {cells.map((cell, i) => <td key={i} className={typeof cell === 'string' ? undefined : 'r'}>
        {typeof cell === 'string' ? oneLine(cell) : cell === null ? <span className="mut">—</span> : number.format(cell)}
      </td>)}
    </tr>)}</tbody>
  </table></div>
}

function Stat({ props }: Parameters<View<'Stat'>>[0]) {
  return <div className="cv-stat">
    <strong>{oneLine(props.value)}</strong>
    <span>{oneLine(props.label)}</span>
    {props.note && <small>{oneLine(props.note)}</small>}
  </div>
}

// Series differ by shape, not colour: a fill pattern for bars, a dash and a marker for lines.
const DASHES = [undefined, '8 5', '2 4', '12 4 2 4', '5 3', '1 6']

function Marker({ shape, x, y }: { shape: number; x: number; y: number }) {
  switch (shape % 6) {
    case 1: return <rect className="p" x={x - 4} y={y - 4} width={8} height={8} />
    case 2: return <path className="p" d={`M${x} ${y - 5}L${x + 5} ${y + 4}L${x - 5} ${y + 4}Z`} />
    case 3: return <path className="p" d={`M${x} ${y - 5.5}L${x + 5.5} ${y}L${x} ${y + 5.5}L${x - 5.5} ${y}Z`} />
    case 4: return <path className="p x" d={`M${x - 4} ${y - 4}L${x + 4} ${y + 4}M${x + 4} ${y - 4}L${x - 4} ${y + 4}`} />
    case 5: return <circle className="p o" cx={x} cy={y} r={4} />
    default: return <circle className="p" cx={x} cy={y} r={4.5} />
  }
}

function Swatch({ index, line }: { index: number; line: boolean }) {
  if (!line) {return <i className="cv-sw" data-s={index} aria-hidden="true" />}
  return <svg className="cv-lsw" viewBox="0 0 24 12" aria-hidden="true">
    <line x1={1} x2={23} y1={6} y2={6} strokeDasharray={DASHES[index]} /><Marker shape={index} x={12} y={6} />
  </svg>
}

type Series = { name: string; values: Array<number | null>; index: number }

// The scale follows the data: the agent picks the unit, so `%` can mean 0.9 just as well as 90.
function range(series: ReadonlyArray<Series>) {
  const values = series.flatMap(s => s.values).filter((v): v is number => v !== null)
  const lo = Math.min(0, ...values)
  const hi = Math.max(0, ...values)
  return { lo, hi: hi === lo ? lo + 1 : hi }
}

function Bars({ labels, series, unit }: { labels: Array<string>; series: Array<Series>; unit?: string | null }) {
  const { lo, hi } = range(series)
  const at = (v: number) => (v - lo) / (hi - lo) * 82
  const suffix = unit ? (unit === '%' ? '' : '\u00a0') + oneLine(unit) : ''
  return <div className="cv-bars">
    {labels.map((label, i) => <Fragment key={i}>
      <span>{oneLine(label)}</span>
      <div>{series.map(s => {
        const value = s.values[i] ?? null
        const start = value === null ? 0 : at(Math.min(0, value))
        const width = value === null ? 0 : Math.abs(at(value) - at(0))
        return <div key={s.index} className="cv-bar" data-s={s.index} title={oneLine(label) + ' · ' + oneLine(s.name) + ': ' + show(value) + suffix}>
          <i style={{ marginLeft: start + '%', width: width + '%' }} hidden={value === null} />
          <span className="num">{show(value)}{value !== null && suffix}</span>
        </div>
      })}</div>
    </Fragment>)}
  </div>
}

const W = 680, H = 250, T = 14, B = 222

function Lines({ labels, series, unit }: { labels: Array<string>; series: Array<Series>; unit?: string | null }) {
  const [hover, point] = useState<number>()
  const [focus, select] = useState<number>()
  const { lo, hi } = range(series)
  const ticks = Array.from({ length: 5 }, (_, i) => {
    const value = lo + (hi - lo) * i / 4
    return { label: number.format(Number(value.toPrecision(4))), y: B - (B - T) * i / 4 }
  })
  const left = Math.max(34, ...ticks.map(t => t.label.length * 7 + 12))
  const last = labels.length - 1
  const step = (W - left - 24) / Math.max(1, last)
  const x = (i: number) => last ? left + i * step : (left + W - 24) / 2
  const y = (v: number) => B - (v - lo) / (hi - lo) * (B - T)
  const index = hover ?? focus
  const suffix = unit ? (unit === '%' ? '' : '\u00a0') + oneLine(unit) : ''
  const fit = Math.max(3, Math.floor((step - 6) / 7))
  const short = (text: string) => Array.from(text).length > fit ? Array.from(text).slice(0, fit - 1).join('') + '…' : text
  function move(e: KeyboardEvent<HTMLDivElement>) {
    const now = index ?? 0
    const next = e.key === 'Home' ? 0 : e.key === 'End' ? last
      : e.key === 'ArrowLeft' || e.key === 'ArrowDown' ? now - 1 : e.key === 'ArrowRight' || e.key === 'ArrowUp' ? now + 1 : undefined
    if (next === undefined) {return}
    e.preventDefault()
    point(undefined)
    select(Math.max(0, Math.min(last, next)))
  }
  const tip = index === undefined ? undefined : [oneLine(labels[index] ?? ''),
    ...series.map(s => (series.length > 1 ? oneLine(s.name) + ': ' : '') + show(s.values[index] ?? null) + (s.values[index] === null ? '' : suffix))]
  const tipValue = index === undefined ? undefined : series.map(s => s.values[index]).find((v): v is number => v != null)
  return <div className="cv-ln" role="slider" tabIndex={0} aria-label={series.map(s => oneLine(s.name)).join(', ')}
    aria-valuemin={1} aria-valuemax={labels.length} aria-valuenow={(index ?? 0) + 1} aria-valuetext={tip?.join(', ')}
    onKeyDown={move} onFocus={() => select(index ?? 0)} onBlur={() => select(undefined)}>
    <svg viewBox={`0 0 ${W} ${H}`} aria-hidden="true">
      {ticks.map((t, i) => <g key={i}>
        <line className="ax" x1={left} x2={W - 10} y1={t.y} y2={t.y} />
        <text x={left - 8} y={t.y + 4} textAnchor="end">{t.label}</text>
      </g>)}
      {series.map(s => {
        // A missing value breaks the line; it is never drawn as zero.
        const d = s.values.map((v, i) => v === null ? '' : (i && s.values[i - 1] !== null ? 'L' : 'M') + x(i).toFixed(1) + ' ' + y(v).toFixed(1)).join('')
        return <g key={s.index} data-s={s.index}>
          <path className="l" strokeDasharray={DASHES[s.index]} d={d} />
          {s.values.map((v, i) => v === null ? null : <Marker key={i} shape={s.index} x={x(i)} y={y(v)} />)}
        </g>
      })}
      {labels.map((label, i) => <g key={i} data-current={index === i ? '' : undefined}
        onMouseEnter={() => point(i)} onMouseLeave={() => point(undefined)}>
        <rect className="hit" x={x(i) - (last ? step / 2 : 40)} y={T} width={last ? step : 80} height={B - T} />
        {index === i && <line className="cur" x1={x(i)} x2={x(i)} y1={T} y2={B} />}
        <text x={x(i)} y={B + 20} textAnchor="middle">{short(oneLine(label))}</text>
      </g>)}
    </svg>
    {tip && index !== undefined && <div className="cv-tip" role="presentation"
      style={{ left: x(index) / W * 100 + '%', top: (tipValue === undefined ? T : y(tipValue)) / H * 100 + '%' }}>
      {tip.map((line, i) => <span key={i}>{line}</span>)}
    </div>}
  </div>
}

function Chart({ props }: Parameters<View<'Chart'>>[0]) {
  const [hidden, setHidden] = useState<ReadonlySet<number>>(new Set())
  const all = props.series.map((s, index) => ({ ...s, index }))
  const shown = all.filter(s => !hidden.has(s.index))
  const line = props.variant === 'line'
  function toggle(index: number) {
    setHidden(current => {
      const next = new Set(current)
      if (next.has(index)) {next.delete(index)} else if (shown.length > 1) {next.add(index)}
      return next
    })
  }
  return <>
    {line ? <Lines labels={props.labels} series={shown} unit={props.unit} />
      : <Bars labels={props.labels} series={shown} unit={props.unit} />}
    {(all.length > 1 || props.unit) && <div className="b54-leg cv-leg">
      {props.unit && <span>{oneLine(props.unit)}</span>}
      <span className="sp" />
      {all.length > 1 && all.map(s => <button key={s.index} type="button" aria-pressed={!hidden.has(s.index)}
        data-tip={hidden.has(s.index) ? 'Show' : shown.length > 1 ? 'Hide' : undefined} onClick={() => toggle(s.index)}>
        <Swatch index={s.index} line={line} />{oneLine(s.name)}
      </button>)}
    </div>}
  </>
}

function Divider() {
  return <hr className="cv-hr" />
}

function make<K extends Name>(name: K, View: View<K>) {
  const Render = View as (input: { props: Props<K>; build: Build }) => ReactNode
  return createComponentImplementation({ name, schema: z.object(api[name]).strict() },
    ({ props, buildChild }) => <Render props={props as unknown as Props<K>} build={buildChild} />)
}

export const catalog = new Catalog(CATALOG_ID, '1.0', [
  make('Column', Column), make('Row', Row), make('Card', Card), make('Tabs', Tabs), make('Divider', Divider),
  make('Text', Text), make('List', List), make('Table', Table), make('Chart', Chart), make('Stat', Stat),
], [])
