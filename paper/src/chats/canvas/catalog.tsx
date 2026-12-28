import { Fragment, useContext, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, KeyboardEvent, ReactNode } from 'react'
import { z } from 'zod'
import { createComponentImplementation, useSignalValue } from '@a2ui/react'
import { Catalog, computed, getValue } from '@a2ui/web_core'
import type { ComponentContext, ResolveA2uiProps } from '@a2ui/web_core'
import { Formatted } from '../../shared/markdown'
import { Icon } from '../../shared/SpriteIcon'
import { quantities } from '../numbers'
import { gfm } from '../../shared/liveMarkdown'
import type { ExprVal } from './expr'
import { isMsgRecord } from './messages'
import { scalar, calcFn, evaluateExpr, extractVars, formatFn, isSafeSvgPath, whenFn } from './expr'
import { api, CATALOG_ID, originalId, sceneElementSchema } from './schema'
import type { Name, SceneElement } from './schema'
import { LocalCanvas, useCanvasLanguage, useCanvasView } from './state'

type Build = (id: string, basePath?: string) => ReactNode
type Props<K extends Name> = ResolveA2uiProps<z.output<z.ZodObject<(typeof api)[K]>>>
type View<K extends Name> = (input: { props: Props<K>; build: Build; context: ComponentContext }) => ReactNode

const number = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 14 })
const scientific = new Intl.NumberFormat(undefined, { notation: 'scientific', maximumSignificantDigits: 12 })
const exact = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 17 })
const statistic = new Intl.NumberFormat(undefined, { maximumFractionDigits: 4 })
function numeric(value: number) {
  return value !== 0 && (Math.abs(value) < 1e-7 || Math.abs(value) >= 1e11) ? scientific.format(value) : number.format(value)
}
function tickLabels(values: Array<number>) {
  const labels = values.map(numeric)
  return new Set(labels).size < new Set(values).size ? values.map(v=>exact.format(v)) : labels
}
const collator = new Intl.Collator(undefined, { numeric: true })
const TOKEN = /⟦[^⟦⟧]*⟧/gu
const CONTROL_TYPES = new Set(['Slider', 'Choice', 'Toggle'])
const VISUAL_TYPES = new Set(['Scene', 'Chart'])

/** Sources follow the fence; a token the agent left inside is not shown. */
const clean = (value: unknown) => String(value ?? '').replaceAll(TOKEN, '').replaceAll(/[⟦⟧]/gu, '')
const oneLine = (value: unknown) => clean(value).replaceAll(/\s+/gu, ' ').trim()
const show = (value: number | null) => value === null ? '—' : numeric(value)

function formatStatValue(value: unknown): string {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.abs(value) >= 1 && Math.abs(value) < 1e11 ? statistic.format(value) : numeric(value)
  }
  const text = oneLine(value)
  if (/^-?\d+\.\d{5,}$/u.test(text)) {
    const parsed = Number(text)
    if (Number.isFinite(parsed)) {
      return formatStatValue(parsed)
    }
  }
  return text
}

/** A child reference as A2UI resolves it: an id, or an id with a data path. */
function child(build: Build, ref: unknown) {
  if (typeof ref === 'string') {return build(ref)}
  if (!isMsgRecord(ref) || typeof ref.id !== 'string') {return null}
  return build(ref.id, typeof ref.basePath === 'string' ? ref.basePath : undefined)
}
const refId = (ref: unknown): string | undefined => {
  if (typeof ref === 'string') {return ref}
  if (!isMsgRecord(ref)) {return undefined}
  const id = ref.componentId ?? ref.id
  return typeof id === 'string' ? id : undefined
}
const refKey = (ref: unknown, index: number) => refId(ref) ?? String(index)

function controlId(context: ComponentContext) {
  return originalId(context.componentModel.id)
}

function kindOfId(context: ComponentContext, id: unknown): string | undefined {
  return typeof id === 'string' ? context.surfaceComponents.get(id)?.type : undefined
}

function payloadChildIds(context: ComponentContext, id: unknown): Array<unknown> {
  if (typeof id !== 'string') {return []}
  const props = context.surfaceComponents.get(id)?.properties
  if (!props) {return []}
  if (Array.isArray(props.children)) {return props.children}
  if (typeof props.child === 'string') {return [props.child]}
  return []
}

function isControlId(context: ComponentContext, id: unknown, depth = 0): boolean {
  if (depth > 2) {return false}
  const type = kindOfId(context, id)
  if (!type) {return false}
  if (CONTROL_TYPES.has(type)) {return true}
  if (type === 'Row' || type === 'Column' || type === 'Card') {
    const kids = payloadChildIds(context, id)
    return kids.length > 0 && kids.every(kid => isControlId(context, kid, depth + 1))
  }
  return false
}

function isVisualId(context: ComponentContext, id: unknown, depth = 0): boolean {
  if (depth > 2) {return false}
  const type = kindOfId(context, id)
  if (!type) {return false}
  if (VISUAL_TYPES.has(type)) {return true}
  if (type === 'Card' || type === 'Row') {
    return payloadChildIds(context, id).some(kid => isVisualId(context, kid, depth + 1))
  }
  return false
}

function Column({ props, build, context }: Parameters<View<'Column'>>[0]) {
  const children = props.children
  const modelChildren: unknown = context.componentModel.properties?.children
  const rawIds: ReadonlyArray<unknown> | null = Array.isArray(modelChildren) && modelChildren.length === children.length ? modelChildren : null
  if (rawIds) {
    const entries = children.map((ref, index) => ({
      ref,
      rawId: rawIds[index],
      index,
      visual: isVisualId(context, rawIds[index]),
      control: isControlId(context, rawIds[index]),
    }))
    const visualCount = entries.filter(e => e.visual).length
    const hasControl = entries.some(e => e.control)
    if (visualCount === 1 && hasControl) {
      const content = entries.filter(e => !e.control)
      const controls = entries.filter(e => e.control)
      const visualIdx = content.findIndex(e => e.visual)
      if (visualIdx >= 0) {
        return <div className="cv-col">
          {content.slice(0, visualIdx + 1).map(e => <div key={refKey(e.ref, e.index)}>{child(build, e.ref)}</div>)}
          <div key="__cv_deck" className="cv-deck">
            {controls.map(e => <div key={refKey(e.ref, e.index)}>{child(build, e.ref)}</div>)}
          </div>
          {content.slice(visualIdx + 1).map(e => <div key={refKey(e.ref, e.index)}>{child(build, e.ref)}</div>)}
        </div>
      }
    }
    if (visualCount > 1 && hasControl) {
      const out: Array<ReactNode> = []
      let pendingControls: Array<(typeof entries)[number]> = []
      let seenVisual = false
      const flushDeck = (deckKey: string) => {
        if (!pendingControls.length) {return}
        out.push(<div key={deckKey} className="cv-deck">
          {pendingControls.map(e => <div key={refKey(e.ref, e.index)}>{child(build, e.ref)}</div>)}
        </div>)
        pendingControls = []
      }
      for (const e of entries) {
        if (e.control) {
          pendingControls.push(e)
        } else {
          if (seenVisual && e.visual) {flushDeck('__cv_deck_' + e.index)}
          out.push(<div key={refKey(e.ref, e.index)}>{child(build, e.ref)}</div>)
          if (e.visual) {
            seenVisual = true
            flushDeck('__cv_deck_after_' + e.index)
          }
        }
      }
      flushDeck('__cv_deck_end')
      return <div className="cv-col">{out}</div>
    }
  }
  return <div className="cv-col">{children.map((ref, i) => <div key={refKey(ref, i)}>{child(build, ref)}</div>)}</div>
}

function Row({ props, build, context }: Parameters<View<'Row'>>[0]) {
  const children = props.children
  const modelChildren: unknown = context.componentModel.properties?.children
  const rawIds: ReadonlyArray<unknown> | null = Array.isArray(modelChildren) && modelChildren.length === children.length ? modelChildren : null
  const kinds = rawIds ? rawIds.map(id => kindOfId(context, id)) : []
  if (kinds.length > 0 && kinds.every(k => k === 'Toggle')) {
    return <div className="cv-ctl-pills">
      {children.map((ref, i) => <div key={refKey(ref, i)}>{child(build, ref)}</div>)}
    </div>
  }
  if (kinds.length > 0 && kinds.every(k => k === 'Choice')) {
    return <div className="cv-ctl-bar">
      {children.map((ref, i) => <div key={refKey(ref, i)}>{child(build, ref)}</div>)}
    </div>
  }
  if (kinds.length > 0 && kinds.every(k => k === 'Slider')) {
    return <div className="cv-ctl-sliders">
      {children.map((ref, i) => <div key={refKey(ref, i)}>{child(build, ref)}</div>)}
    </div>
  }
  if (kinds.length > 0 && kinds.every(k => k !== null && k !== undefined && CONTROL_TYPES.has(k))) {
    return <div className="cv-ctl-mixed">
      {children.map((ref, i) => <div key={refKey(ref, i)}>{child(build, ref)}</div>)}
    </div>
  }
  const layout: CSSProperties & { '--n': number } = { '--n': children.length }
  return <div className="cv-row" style={layout}>
    {children.map((ref, i) => <div key={refKey(ref, i)}>{child(build, ref)}</div>)}
  </div>
}

function Card({ props, build }: Parameters<View<'Card'>>[0]) {
  return <section className="cv-card">
    {props.title !== null && props.title !== undefined && oneLine(props.title) && <h5><Formatted inline text={oneLine(props.title)} /></h5>}
    {child(build, props.child)}
  </section>
}

function Tabs({ props, build, context }: Parameters<View<'Tabs'>>[0]) {
  const [chosen, choose] = useCanvasView<number>('tab:' + controlId(context),0, a=>a[0] ?? 0, i=>[i])
  const base = useId()
  const tabs = props.tabs
  const index = Math.min(chosen, tabs.length - 1)
  const tab = tabs[index]
  function key(e: KeyboardEvent<HTMLDivElement>) {
    const last = tabs.length - 1
    const next = e.key === 'ArrowRight' ? index + 1 : e.key === 'ArrowLeft' ? index - 1
      : e.key === 'Home' ? 0 : e.key === 'End' ? last : undefined
    if (next === undefined) {return}
    e.preventDefault()
    const target = (next + last + 1) % (last + 1)
    choose(target)
    e.currentTarget.querySelectorAll<HTMLButtonElement>('[role=tab]')[target]?.focus()
  }
  return <div className="cv-tabs" data-control={controlId(context)}>
    <div role="tablist" onKeyDown={key}>
      {tabs.map((item, i) => <button key={i} type="button" role="tab" id={base + 't' + i}
        aria-selected={i === index} aria-controls={base + 'p'} tabIndex={i === index ? 0 : -1}
        onClick={() => choose(i)}>{oneLine(item.title)}</button>)}
    </div>
    <div role="tabpanel" id={base + 'p'} aria-labelledby={base + 't' + index}>{tab && child(build, tab.child)}</div>
  </div>
}

function Text({ props }: Parameters<View<'Text'>>[0]) {
  const variant = props.variant ?? 'body'
  const raw = clean(props.text)
  if (!raw.trim()) {return null}
  if (variant === 'body') {return <div className="cv-text"><Formatted text={raw} /></div>}
  const text = <Formatted inline text={oneLine(raw)} />
  return variant === 'title' ? <h4 className="cv-title">{text}</h4>
    : variant === 'subtitle' ? <h5 className="cv-sub">{text}</h5>
      : <p className="cv-cap">{text}</p>
}

function List({ props }: Parameters<View<'List'>>[0]) {
  const items = props.items.map((item, i) => <li key={i}><Formatted inline text={oneLine(item)} /></li>)
  return props.ordered ? <ol className="cv-list">{items}</ol> : <ul className="cv-list">{items}</ul>
}

type Cell = string | number | null
type Sort = { index: number; ascending: boolean }

/** Rows in the chosen order; empty cells stay last both ways. */
export function sortRows(rows: ReadonlyArray<ReadonlyArray<Cell>>, sort: Sort | undefined) {
  const ordered = rows.map((cells, index) => ({ cells, index }))
  if (!sort) {return ordered}
  const at = (row: ReadonlyArray<Cell>) => row[sort.index] ?? null
  const numeric = quantities(rows.map(at))
  return ordered.sort((a, b) => {
    const x = at(a.cells), y = at(b.cells)
    if (x === null || y === null) {return x === y ? a.index - b.index : x === null ? 1 : -1}
    const order = numeric ? Number(numeric[a.index]) - Number(numeric[b.index]) : collator.compare(String(x), String(y))
    return (sort.ascending ? order : -order) || a.index - b.index
  })
}

function Table({ props, context }: Parameters<View<'Table'>>[0]) {
  const [sort, setSort] = useCanvasView<Sort | undefined>('table:' + controlId(context),undefined,
    a=>({index:a[0] ?? 0,ascending:a[1]===1}), s=>s ? [s.index,Number(s.ascending)] : [])
  const columns = props.columns
  const rawRows = props.rows
  const rows = useMemo(() => sortRows(rawRows, sort), [rawRows, sort])
  const numericColumns = columns.map((_, i) => rawRows.every(row => typeof row[i] !== 'string'))
  return <div className="b54-tw" data-control={controlId(context)}><table>
    <thead><tr>{columns.map((column, index) =>
      <th key={index} scope="col" className={numericColumns[index] ? 'r' : undefined}
        aria-sort={sort?.index === index ? sort.ascending ? 'ascending' : 'descending' : undefined}>
        <button type="button" onClick={() => setSort(current => ({ index, ascending: current?.index !== index || !current.ascending }))}>
          <Formatted inline text={oneLine(column)} />{sort?.index === index &&
            <Icon className="cv-sort" name={sort.ascending ? 'arrow-up' : 'arrow-down'} size={14}/>}
        </button>
      </th>)}</tr></thead>
    <tbody>{rows.map(({ cells, index }) => <tr key={index}>
      {cells.map((cell, i) => <td key={i} className={typeof cell === 'string' ? undefined : 'r'}
        data-raw={typeof cell === 'number' ? cell : undefined} title={typeof cell === 'number' ? String(cell) : undefined}>
        {typeof cell === 'string' ? <Formatted inline text={oneLine(cell)} /> : cell === null ? <span className="mut">—</span> : numeric(cell)}
      </td>)}
    </tr>)}</tbody>
  </table></div>
}

function Stat({ props }: Parameters<View<'Stat'>>[0]) {
  return <div className="cv-stat">
    <strong title={oneLine(props.value)}>{formatStatValue(props.value)}</strong>
    <span><Formatted inline text={oneLine(props.label)} /></span>
    {props.note !== null && props.note !== undefined && oneLine(props.note) && <small><Formatted inline text={oneLine(props.note)} /></small>}
  </div>
}

function isSetter(value: unknown): value is (next:number|string|boolean)=>void {
  return typeof value === 'function'
}

function digits(value:number) {
  const [mantissa,exponent] = String(value).split('e')
  return (mantissa?.split('.')[1]?.length ?? 0) - Number(exponent ?? 0)
}

function Slider({ props, context }: Parameters<View<'Slider'>>[0]) {
  const local = useContext(LocalCanvas)
  const labelId = useId()
  const inputId = useId()
  const min = Number(props.min)
  const max = Number(props.max)
  const raw: unknown = props.value
  const val = typeof raw === 'number' && Number.isFinite(raw) ? Math.min(Math.max(raw, min), max) : min
  const span = max - min
  // Align the native range grid with the initial value and both endpoints. A
  // hundredth of the span alone would, for example, round 2 to 1.99 in [1,10].
  const power = Math.min(Math.floor(Math.log10(span)) - 2,-digits(val),-digits(min),-digits(max))
  const step = typeof props.step === 'number' && props.step > 0 ? props.step
    : Math.max(Number.MIN_VALUE, Number('1e' + power))
  const setValue = isSetter(props.setValue) ? props.setValue : undefined
  const unit = props.unit
  const suffix = unit ? (unit === '%' ? '' : '\u00a0') + oneLine(unit) : ''
  return <label className="cv-slider" data-control={controlId(context)} htmlFor={inputId}>
    <span className="cv-slider-top">
      <span className="cv-ctl-lbl" id={labelId}><Formatted inline text={oneLine(props.label)} /></span>
      <output className="num" title={String(val)}>{numeric(val)}{suffix}</output>
    </span>
    <input id={inputId} type="range" aria-labelledby={labelId} min={min} max={max} step={step} value={val}
      onChange={e => {
        if (setValue) {
          const next = Number(e.target.value)
          local?.edit(controlId(context),next)
          setValue(next)
        }
      }} />
  </label>
}

function Choice({ props, context }: Parameters<View<'Choice'>>[0]) {
  const local = useContext(LocalCanvas)
  const options = props.options
  const raw = typeof props.value === 'string' ? props.value : ''
  const current = raw || options[0]?.value
  const unknown = !options.some(o => o.value === current)
  const caption = oneLine(props.label) || 'Choice'
  const setValue = isSetter(props.setValue) ? props.setValue : undefined
  function select(value:string) {
    if (!setValue) {return}
    local?.edit(controlId(context),value)
    setValue(value)
  }
  function move(e: KeyboardEvent<HTMLDivElement>) {
    const i = options.findIndex(opt=>opt.value===current)
    const n = options.length
    const index = e.key === 'Home' ? 0 : e.key === 'End' ? n - 1
      : ['ArrowLeft','ArrowUp'].includes(e.key) ? (i+n-1)%n
        : ['ArrowRight','ArrowDown'].includes(e.key) ? (i+1)%n : undefined
    if (index === undefined) {return}
    e.preventDefault()
    const opt = options[index]
    if (opt) {select(opt.value)}
    e.currentTarget.querySelectorAll<HTMLButtonElement>('[role=radio]')[index]?.focus()
  }
  return <div className="cv-choice" data-control={controlId(context)} data-snapshot={unknown ? caption + ' · ' + raw : undefined}>
    {(unknown || oneLine(props.label)) && <span className="cv-ctl-lbl"><Formatted inline text={caption}/>{unknown && ' · ' + raw}</span>}
    <div role="radiogroup" className="cv-choice-grp" aria-label={oneLine(props.label) || 'Choice'} onKeyDown={move}>
      {options.map(opt => <button key={opt.value} type="button" role="radio"
        aria-checked={current === opt.value} tabIndex={(unknown ? options[0]?.value : current) === opt.value ? 0 : -1} onClick={() => select(opt.value)}>
        <Formatted inline text={oneLine(opt.label)} />
      </button>)}
    </div>
  </div>
}

function Toggle({ props, context }: Parameters<View<'Toggle'>>[0]) {
  const local = useContext(LocalCanvas)
  const on = Boolean(props.value)
  const setValue = isSetter(props.setValue) ? props.setValue : undefined
  const label = oneLine(props.label)
  return <label className="cv-toggle" data-checked={on ? 'true' : undefined} data-control={controlId(context)}>
    <span className="cv-ctl-lbl"><Formatted inline text={label} /></span>
    <button type="button" role="switch" aria-checked={on} className="cv-switch"
      aria-label={label} onClick={() => { if (setValue) {local?.edit(controlId(context),!on);setValue(!on)} }}>
      <span className="cv-switch-thumb" aria-hidden="true" />
    </button>
  </label>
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

// Bars anchor at 0 so bar lengths stay proportional.
function barRange(series: ReadonlyArray<Series>) {
  const values = series.flatMap(s => s.values).filter((v): v is number => v !== null)
  const lo = Math.min(0, ...values)
  const hi = Math.max(0, ...values)
  return { lo, hi: hi === lo ? lo + 1 : hi }
}

function niceStep(span: number, targetIntervals: number): number {
  const rough = span / Math.max(1, targetIntervals)
  const pow = Math.pow(10, Math.floor(Math.log10(rough)))
  const frac = rough / pow
  const mult = frac <= 1 ? 1 : frac <= 2 ? 2 : frac <= 2.5 ? 2.5 : frac <= 5 ? 5 : 10
  return mult * pow
}

function axisTicks(input: Array<number>) {
  const values = [...new Set(input.filter(Number.isFinite))]
  const rounded = values.map(v=>Number(v.toPrecision(12)))
  return new Set(rounded).size === values.length ? rounded : values
}

// Lines scale to the data with clean nice-step ticks; non-negative series never dip below zero.
function niceLineScale(series: ReadonlyArray<Series>, yRange?: ReadonlyArray<number> | null) {
  const lower = yRange?.[0], upper = yRange?.[1]
  if (yRange?.length === 2 && lower !== undefined && upper !== undefined && upper > lower) {
    const lo = lower, hi = upper
    const values = axisTicks(Array.from({ length: 5 }, (_, i) => lo + (hi - lo) * (i / 4)))
    return { lo, hi, values }
  }
  const values = series.flatMap(s => s.values).filter((v): v is number => v !== null && Number.isFinite(v))
  if (!values.length) {return { lo: 0, hi: 1, values: [0, 0.25, 0.5, 0.75, 1] }}
  const min = Math.min(...values)
  const max = Math.max(...values)
  let rawLo: number
  let rawHi: number
  if (min === max) {
    const pad = Math.abs(min) * 0.1 || 1
    rawLo = min >= 0 ? Math.max(0, min - pad) : min - pad
    rawHi = max + pad
  } else {
    const span = max - min
    const pad = span * 0.08
    rawLo = min - pad
    if (min >= 0 && (rawLo < 0 || min <= max * 0.15)) {rawLo = 0}
    rawHi = max + span * 0.04
  }
  let step = niceStep(Math.max(rawHi - rawLo, Number.MIN_VALUE * 10), 5)
  let lo = Math.floor(rawLo / step) * step
  if (min >= 0 && lo < 0) {lo = 0}
  let hi = Math.ceil(rawHi / step) * step
  let count = Math.round((hi - lo) / step)
  if (count < 4) {
    step = step / 2
    lo = Math.floor(rawLo / step) * step
    if (min >= 0 && lo < 0) {lo = 0}
    hi = Math.ceil(rawHi / step) * step
    count = Math.round((hi - lo) / step)
  } else if (count > 7) {
    step = step * 2
    lo = Math.floor(rawLo / step) * step
    if (min >= 0 && lo < 0) {lo = 0}
    hi = Math.ceil(rawHi / step) * step
    count = Math.round((hi - lo) / step)
  }
  if (!Number.isFinite(count) || count < 1 || count > 16 || !(hi > lo)) {
    return {lo:min,hi:max,values:axisTicks([min,max])}
  }
  const tickValues = axisTicks(Array.from({ length: count + 1 }, (_, i) => lo + step * i))
  return { lo, hi, values: tickValues }
}

function Bars({ labels, series, unit }: { labels: Array<string>; series: Array<Series>; unit?: string | null }) {
  const { lo, hi } = barRange(series)
  const hasZeroLine = lo < 0 && hi > 0
  const at = (v: number) => (v - lo) / (hi - lo) * 100
  const suffix = unit ? (unit === '%' ? '' : '\u00a0') + oneLine(unit) : ''
  return <div className="cv-bars">
    {labels.map((label, i) => <Fragment key={i}>
      <span>{oneLine(label)}</span>
      <div>{series.map(s => {
        const value = s.values[i] ?? null
        const start = value === null ? 0 : at(Math.min(0, value))
        const width = value === null ? 0 : Math.abs(at(value) - at(0))
        return <div key={s.index} className="cv-bar" data-s={s.index} title={oneLine(label) + ' · ' + oneLine(s.name) + ': ' + show(value) + suffix}>
          <span className="cv-bar-track" aria-hidden="true">
            {hasZeroLine && <b className="cv-bar-zero" style={{ left: at(0) + '%' }} />}
            <i style={{ marginLeft: start + '%', width: width + '%' }} hidden={value === null} />
          </span>
          <span className="num">{show(value)}{value !== null && suffix}</span>
        </div>
      })}</div>
    </Fragment>)}
  </div>
}

const T = 18, B = 220

/** SVG, accessible values and clipboard snapshots need plain labels, including
 * the visible text of a Markdown link. Leave the destination out of all three. */
function chartLabel(value:string) {
  const text=oneLine(value)
  if (!text.includes('](')) {return text}
  let label='', cursor=0
  gfm.parse(text).iterate({enter(ref){
    if (ref.name!=='Link' && ref.name!=='Image') {return true}
    const [open,close]=ref.node.getChildren('LinkMark')
    if (open && close) {
      label+=text.slice(cursor,ref.from)+text.slice(open.to,close.from)
      cursor=ref.to
    }
    return false
  }})
  return label+text.slice(cursor)
}

// Keep the ticks legible when a side panel or a narrow window shrinks the plot.
function usePlotWidth() {
  const plot=useRef<HTMLDivElement>(null)
  const [width,resize]=useState(680)
  useLayoutEffect(()=>{
    if (!plot.current || typeof ResizeObserver==='undefined') {return}
    const observer=new ResizeObserver(entries=>{
      const current=entries[0]?.contentRect.width
      if (current) {resize(Math.max(206,Math.min(680,Math.round(current))))}
    })
    observer.observe(plot.current)
    return ()=>observer.disconnect()
  },[])
  return [plot,width] as const
}

// The tooltip is translated relative to its own size. Container units keep
// the allowed translation inside the plot, clear of both axes and captions.
function tipPosition(x:number, y:number, left:number, width:number, height:number): CSSProperties {
  const size=(value:number)=>value/width*100+'cqi'
  return {
    left:x/width*100+'%', top:y/height*100+'%', maxWidth:size(width-left),
    translate:`clamp(${size(left-x)}, -50%, calc(${size(width-x)} - 100%)) `+
      `clamp(${size(T-y)}, var(--cv-tip-y), calc(${size(B-y)} - 100%))`,
  }
}

function tickSpacing(labels:ReadonlyArray<string>, separation:number, numericAxis:boolean) {
  const length=Math.max(1,...labels.map(label=>label.length))
  const needed=8+9*(numericAxis ? length : Math.min(5,length))
  return Math.max(1,Math.ceil(needed/Math.max(1,separation)))
}

function hasTick(i:number, last:number, every:number) {
  return i===0 || i===last || i%every===0 && last-i>=every
}

/** Trim at the crossings, preserving discontinuities. Clamping each y
 * would incorrectly draw a horizontal segment where the line left the plot. */
function seriesPath(values: Series['values'], x: (i:number)=>number, y: (value:number)=>number, lo:number,hi:number) {
  const point = (i:number,v:number) => x(i).toFixed(1)+' '+y(v).toFixed(1)
  return values.map((v,i)=>{
    if (v === null) {return ''}
    const prev = values[i-1]
    if (prev === null || prev === undefined) {return v < lo || v > hi ? '' : 'M'+point(i,v)}
    if ((prev < lo && v < lo) || (prev > hi && v > hi)) {return ''}
    const crossing = (at:number) => point(i-1+(at-prev)/(v-prev),at)
    const from = prev < lo ? 'M'+crossing(lo) : prev > hi ? 'M'+crossing(hi) : ''
    return from+'L'+(v < lo ? crossing(lo) : v > hi ? crossing(hi) : point(i,v))
  }).join('')
}

function Lines({ labels, series, unit, yRange, xLabel, dense, xDomain }: {
  labels: Array<string>
  series: Array<Series>
  unit?: string | null
  yRange?: ReadonlyArray<number> | null
  xLabel?: string | null
  dense?: boolean
  xDomain?: readonly [number, number]
}) {
  const [hover, point] = useState<number>()
  const [focus, select] = useState<number>()
  const [plot,W]=usePlotWidth()
  const clip = useId().replaceAll(':','')
  const H = xLabel ? 272 : 250
  const { lo, hi, values: tickValues } = niceLineScale(series, yRange)
  const formatted = tickLabels(tickValues)
  const ticks = tickValues.map((value,i) => ({
    label: formatted[i] ?? String(value),
    y: B - (value - lo) / (hi - lo) * (B - T),
  }))
  const left = Math.max(38, ...ticks.map(t => t.label.length * 7.2 + 14))
  const last = labels.length - 1
  const step = (W - left - 24) / Math.max(1, last)
  const x = (i: number) => last ? left + i * step : (left + W - 24) / 2
  const y = (v: number) => B - (v - lo) / (hi - lo) * (B - T)
  const yBase = y(Math.max(lo, Math.min(hi, 0)))
  const niceXTicks = useMemo(() => {
    if (!xDomain || !(xDomain[1] > xDomain[0])) {return null}
    const [x0, x1] = xDomain
    const stepX = niceStep(x1 - x0, 5)
    if (!Number.isFinite(stepX) || !(stepX>0)) {return null}
    const first = Math.ceil(x0 / stepX - 1e-10)
    const values: Array<number> = []
    for (let i=0;i<12;i++) {
      const v = (first+i)*stepX
      if (v>x1+stepX*1e-10) {break}
      values.push(v)
    }
    const ticks = axisTicks(values)
    const labels = tickLabels(ticks)
    return ticks.length >= 2 ? ticks.map((value,i)=>({value,label:labels[i] ?? String(value)})) : null
  }, [xDomain])
  const xTickPos = (value: number) => {
    if (!xDomain || !(xDomain[1] > xDomain[0])) {return left}
    return left + ((value - xDomain[0]) / (xDomain[1] - xDomain[0])) * (W - left - 24)
  }
  const index = hover ?? focus
  const suffix = unit ? (unit === '%' ? '' : '\u00a0') + oneLine(unit) : ''
  const labelStep = Math.max(tickSpacing(labels,step,!!dense), dense || labels.length > 9 ? Math.ceil(labels.length / 6) : 1)
  const numericStep = niceXTicks && niceXTicks[0] && niceXTicks[1]
    ? tickSpacing(niceXTicks.map(t=>t.label),xTickPos(niceXTicks[1].value)-xTickPos(niceXTicks[0].value),true) : 1
  const fit = Math.max(3, Math.floor((step * labelStep - 8) / 9))
  const short = (text: string) => Array.from(text).length > fit ? Array.from(text).slice(0, fit - 1).join('') + '…' : text
  const showMarker = !dense || labels.length <= 18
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
  const tipValue = index === undefined ? undefined : series.map(s => s.values[index]).find((v): v is number => v !== null && v !== undefined)
  return <div ref={plot} className="cv-ln" role="slider" tabIndex={0} aria-label={series.map(s => oneLine(s.name)).join(', ')}
    aria-valuemin={1} aria-valuemax={labels.length} aria-valuenow={(index ?? 0) + 1} aria-valuetext={tip?.join(', ')}
    onKeyDown={move} onFocus={() => select(index ?? 0)} onBlur={() => select(undefined)}>
    <svg viewBox={`0 0 ${W} ${H}`} aria-hidden="true">
      <defs><clipPath id={clip}><rect x={left-7} y={T-7} width={W-left-10} height={B-T+14}/></clipPath></defs>
      {ticks.map((t, i) => <g key={i}>
        <line className={i === 0 ? 'ax ax-base' : 'ax'} x1={left} x2={W - 10} y1={t.y} y2={t.y} />
        <text x={left - 8} y={t.y + 4} textAnchor="end">{t.label}</text>
      </g>)}
      {series.map((s, si) => {
        // A missing value breaks the line; it is never drawn as zero.
        const d = seriesPath(s.values,x,y,lo,hi)
        const inRange = (v: number | null | undefined):v is number => typeof v === 'number' && v >= lo && v <= hi
        const drawArea = si === 0 && series.length <= 2 && s.values.length >= 2 && s.values.every(inRange) && d.length > 0
        const areaD = drawArea ? `${d}L${x(s.values.length - 1).toFixed(1)} ${yBase.toFixed(1)}L${x(0).toFixed(1)} ${yBase.toFixed(1)}Z` : ''
        return <g key={s.index} data-s={s.index} clipPath={'url(#'+clip+')'}>
          {drawArea && <path className="cv-area" d={areaD} />}
          <path className="l" strokeDasharray={DASHES[s.index]} d={d} />
          {showMarker && s.values.map((v, i) => !inRange(v) ? null : <Marker key={i} shape={s.index} x={x(i)} y={y(v)} />)}
          {!showMarker && index !== undefined && inRange(s.values[index]) && <Marker shape={s.index} x={x(index)} y={y(s.values[index])} />}
        </g>
      })}
      {labels.map((label, i) => {
        const showTick = !niceXTicks && hasTick(i,last,labelStep)
        const start=i===0 ? left-5 : x(i)-step/2
        const end=i===last ? W-19 : x(i)+step/2
        return <g key={i} data-current={index === i ? '' : undefined}
          onMouseEnter={() => point(i)} onMouseLeave={() => point(undefined)}>
          <rect className="hit" x={start} y={T} width={end-start} height={B - T} />
          {index === i && <line className="cur" x1={x(i)} x2={x(i)} y1={T} y2={B} />}
          {showTick && <text x={x(i)} y={B + 22} textAnchor="middle">{dense ? label : short(oneLine(label))}</text>}
        </g>
      })}
      {niceXTicks && niceXTicks.map((t,i) => hasTick(i,niceXTicks.length-1,numericStep) && (
        <text key={'xt-' + t.value} x={xTickPos(t.value)} y={B + 22} textAnchor="middle">{t.label}</text>
      ))}
      {xLabel && <text x={(left + W - 10) / 2} y={H - 6} textAnchor="middle" className="cv-xlbl">{oneLine(xLabel)}</text>}
    </svg>
    {tip && index !== undefined && <div className={'cv-tip' + (tipValue !== undefined && y(tipValue) < T + 58 ? ' cv-tip--below' : '')} role="presentation"
      style={tipPosition(x(index),Math.max(T,Math.min(B,tipValue === undefined ? T : y(tipValue))),left,W,H)}>
      {tip.map((line, i) => <span key={i}>{line}</span>)}
    </div>}
  </div>
}

type RawSeries = { name: string; values?: Array<number | null> | null; expr?: string | null }

function readDataVars(vars: ReadonlyArray<string>, context: ComponentContext) {
  const env: Record<string, ExprVal> = {}
  for (const name of vars) {
    const pointer = '/' + name.split('.').join('/')
    try {
      env[name] = scalar(getValue(context.dataContext.dataModel.getSignal(pointer)))
    } catch {
      env[name] = undefined
    }
  }
  return env
}

function Chart({ props, context }: Parameters<View<'Chart'>>[0]) {
  const rawSeries: Array<RawSeries> = props.series
  const scope = controlId(context) + ':' + JSON.stringify(rawSeries.map(s=>s.name))
  const [hidden, setHidden] = useCanvasView<ReadonlySet<number>>('hidden:' + scope,new Set(),
    a=>new Set(a.length < rawSeries.length ? a : []), s=>[...s])
  const [expanded, setExpanded] = useCanvasView<boolean>('full:' + scope,false,a=>a[0]===1, v=>[Number(v)])
  const ru = useCanvasLanguage() === 'ru'
  const xRange = props.xRange
  const yRange = props.yRange
  const xLabel = props.xLabel && chartLabel(props.xLabel)
  const samples = typeof props.samples === 'number' ? props.samples : 60
  const hasFormula = rawSeries.some(s => typeof s.expr === 'string' && s.expr.length > 0)

  const formulaVars = useMemo(() => {
    if (!hasFormula) {return []}
    const set = new Set<string>()
    for (const s of rawSeries) {
      if (s.expr) {
        for (const v of extractVars(s.expr)) {
          if (v !== 'x') {set.add(v)}
        }
      }
    }
    return [...set]
  }, [hasFormula, rawSeries])

  const envSignal = useMemo(() => computed(() => readDataVars(formulaVars, context)), [formulaVars, context])
  const env = useSignalValue(envSignal)

  const domain = useMemo(() => {
    if (hasFormula && Array.isArray(xRange) && xRange.length === 2) {
      const x0 = Number(xRange[0])
      const x1 = Number(xRange[1])
      const count = Math.max(10, Math.min(200, samples))
      const xs = Array.from({ length: count }, (_, i) => x0 + (x1 - x0) * i / (count - 1))
      return { xs, labels:tickLabels(xs) }
    }
    return undefined
  }, [hasFormula,xRange,samples])

  const { labels, all } = useMemo(() => {
    if (domain) {
      const computedSeries: Array<Series> = rawSeries.map((s, index) => ({
        name: chartLabel(s.name),
        index,
        values: domain.xs.map(xv => {
          const out = s.expr ? evaluateExpr(s.expr, { ...env, x: xv }) : null
          return typeof out === 'number' && Number.isFinite(out) ? out : null
        }),
      }))
      return { labels: domain.labels, all: computedSeries }
    }
    return {
      labels: Array.isArray(props.labels) ? props.labels.map(chartLabel) : [],
      all: rawSeries.map((s, index) => ({ name: chartLabel(s.name), values: s.values ?? [], index })),
    }
  }, [domain, rawSeries, env, props.labels])

  const visible = all.filter(s => !hidden.has(s.index))
  const shown = visible.length ? visible : all
  const line = props.variant === 'line' || props.variant === 'plot' || hasFormula
  function toggle(index: number) {
    setHidden(current => {
      const next = new Set(current)
      if (next.has(index)) {next.delete(index)} else if (shown.length > 1) {next.add(index)}
      return next
    })
  }
  const xDomain = hasFormula && Array.isArray(xRange) && xRange.length === 2 && Number(xRange[1]) > Number(xRange[0])
    ? [Number(xRange[0]), Number(xRange[1])] as const : undefined
  const low = yRange?.[0], high = yRange?.[1]
  const outside = line && yRange && low !== undefined && high !== undefined
    && shown.some(s=>s.values.some(v=>v!==null && (v<low || v>high)))
  const text = shown.map(s=>{
    const name = oneLine(s.name) + (props.unit ? ', '+oneLine(props.unit) : '')
    const expr = rawSeries[s.index]?.expr
    if (expr && xDomain) {
      const parameters = [...extractVars(expr)].flatMap(v=>v==='x' ? [] : [v+' = '+oneLine(env[v] ?? '—')]).join(', ')
      return [name,expr,(xLabel || 'x')+' ∈ ['+xDomain.join(', ')+']',parameters].filter(Boolean).join(' · ')
    }
    return name+' · '+labels.map((label,i)=>oneLine(label)+' = '+(s.values[i] ?? '—')).join(', ')
  }).join('\n')
  return <figure className="cv-chart" data-control={controlId(context)} data-snapshot={text}>
    {outside && <figcaption className="cv-axis-note">
      {ru ? 'Есть значения за пределами шкалы' : 'Some values exceed the scale'} · {yRange.join(' … ')}
      <button type="button" aria-pressed={expanded} onClick={()=>setExpanded(!expanded)} className="btn sm">
        {expanded ? ru ? 'Исходная шкала' : 'Original range' : ru ? 'Весь диапазон' : 'Full range'}
      </button>
    </figcaption>}
    {(all.length > 1 || props.unit) && <figcaption className="cv-chart-head">
      <div className="b54-leg cv-leg">
        {all.length > 1 && all.map(s => <button key={s.index} type="button" aria-pressed={!hidden.has(s.index)}
          data-tip={hidden.has(s.index) ? 'Show' : shown.length > 1 ? 'Hide' : undefined} onClick={() => toggle(s.index)}>
          <Swatch index={s.index} line={line} />{oneLine(s.name)}
        </button>)}
        <span className="sp" />
        {props.unit !== null && props.unit !== undefined && <span className="cv-chart-unit">{oneLine(props.unit)}</span>}
      </div>
    </figcaption>}
    {line ? <Lines labels={labels} series={shown} unit={props.unit} yRange={outside && expanded ? null : yRange} xLabel={xLabel} dense={hasFormula} xDomain={xDomain} />
      : <Bars labels={labels} series={shown} unit={props.unit} />}
  </figure>
}

// -- declarative vector Scene ---------------------------------------------------------------

const CHAR_WIDTH_FACTOR = 0.64

function splitLong(word: string, limit: number): Array<string> {
  const chars = Array.from(word)
  if (chars.length <= limit) {return [word]}
  const chunks: Array<string> = []
  for (let i = 0; i < chars.length; i += Math.max(2, limit)) {
    chunks.push(chars.slice(i, i + Math.max(2, limit)).join(''))
  }
  return chunks
}

/** Word-wraps and scales an SVG shape label using pure geometry so text fits cleanly without DOM reflows. */
function wrapSvgText(text: string, maxWidth: number, maxHeight: number) {
  const words = text.trim().split(/\s+/u).filter(Boolean)
  if (!words.length) {return { lines: [], fontSize: 13 }}
  const maxLines = maxHeight >= 52 ? 3 : maxHeight >= 34 ? 2 : 1
  const build = (limitChars: number): Array<string> => {
    const out: Array<string> = []
    let cur = ''
    for (const rawWord of words) {
      for (const w of splitLong(rawWord, limitChars)) {
        const candidate = cur ? cur + ' ' + w : w
        if (candidate.length <= limitChars || !cur) {cur = candidate}
        else {out.push(cur); cur = w}
      }
    }
    if (cur) {out.push(cur)}
    return out
  }
  for (let size = 13; size >= 9.5; size -= 0.5) {
    const limit = Math.max(4, Math.floor(maxWidth / (size * CHAR_WIDTH_FACTOR)))
    const lines = build(limit)
    const widest = Math.max(...lines.map(l => l.length)) * size * CHAR_WIDTH_FACTOR
    const tall = lines.length * size * 1.18
    if (lines.length <= maxLines && widest <= maxWidth && tall <= maxHeight + 4) {
      return { lines, fontSize: size }
    }
  }
  const fallbackLimit = Math.max(4, Math.floor(maxWidth / (9.5 * CHAR_WIDTH_FACTOR)))
  const lines = build(fallbackLimit).slice(0, maxLines)
  const longest = Math.max(...lines.map(l => l.length), 1)
  const fitted = Math.max(8, Math.min(9.5, Math.floor((maxWidth / (longest * CHAR_WIDTH_FACTOR)) * 2) / 2))
  return { lines, fontSize: fitted }
}

function SceneLabel({ x, y, text, maxWidth, maxHeight }: {
  x: number; y: number; text: string; maxWidth: number; maxHeight: number
}) {
  if (!text) {return null}
  const { lines, fontSize } = wrapSvgText(text, Math.max(24, maxWidth), Math.max(16, maxHeight))
  if (!lines.length) {return null}
  const style = fontSize !== 13 ? { fontSize } : undefined
  if (lines.length === 1) {
    return <text x={x} y={y + fontSize * 0.34} textAnchor="middle" className="cv-scene-lbl" style={style}>{lines[0]}</text>
  }
  const lh = fontSize * 1.18
  const startY = y - ((lines.length - 1) * lh) / 2 + fontSize * 0.34
  return <text x={x} textAnchor="middle" className="cv-scene-lbl" style={style}>
    {lines.map((line, i) => <tspan key={i} x={x} y={startY + i * lh}>{i < lines.length - 1 ? line + ' ' : line}</tspan>)}
  </text>
}

const TONE_COLOR = {
  ink: 'var(--kb-ink)',
  muted: 'var(--kb-muted)',
  accent: 'var(--kb-accent)',
  positive: 'var(--cv-positive)',
  negative: 'var(--cv-negative)',
  caution: 'var(--cv-caution)',
  info: 'var(--cv-info)',
}

type Tone = keyof typeof TONE_COLOR
const TONE_SOFT = {
  ink: 'color-mix(in oklab, var(--kb-ink) 9%, transparent)',
  muted: 'color-mix(in oklab, var(--kb-muted) 12%, transparent)',
  accent: 'var(--kb-accent-soft)',
  positive: 'var(--cv-positive-soft)',
  negative: 'var(--cv-negative-soft)',
  caution: 'var(--cv-caution-soft)',
  info: 'var(--cv-info-soft)',
} satisfies Record<Tone, string>

function resolveDyn(val: unknown, context: ComponentContext, depth = 0): ExprVal {
  if (depth > 10 || !isMsgRecord(val)) {return scalar(val)}
  const obj = val
  if (typeof obj['@path'] === 'string') {
    try {
      return scalar(getValue(context.dataContext.dataModel.getSignal(obj['@path'])))
    } catch {
      return undefined
    }
  }
  if (typeof obj['@call'] === 'string') {
    const rawArgs = isMsgRecord(obj.args) ? obj.args : {}
    const args: Record<string, ExprVal> = {}
    for (const [k, v] of Object.entries(rawArgs)) {
      args[k] = resolveDyn(v, context, depth + 1)
    }
    const call = obj['@call']
    if (call === 'calc' && typeof args.expr === 'string') {
      const env = { ...readDataVars(extractVars(args.expr), context), ...args }
      return evaluateExpr(args.expr, env)
    }
    if (call === 'format' && typeof args.template === 'string') {
      const vars: Array<string> = []
      for (const m of args.template.matchAll(/\{([A-Za-z_][A-Za-z0-9_.]*)(?::\.([0-6])f)?\}/gu)) {
        if (m[1] && !vars.includes(m[1])) {vars.push(m[1])}
      }
      const env = { ...readDataVars(vars, context), ...args }
      const defDigits = typeof args.digits === 'number' ? args.digits : undefined
      return args.template.replaceAll(/\{([A-Za-z_][A-Za-z0-9_.]*)(?::\.([0-6])f)?\}/gu, (_f, name: string, d?: string) => {
        const v = env[name]
        if (v === undefined || v === null) {return '—'}
        if (typeof v === 'number' && Number.isFinite(v)) {
          const dig = d !== undefined ? Number(d) : defDigits
          return dig !== undefined
            ? new Intl.NumberFormat(undefined, { minimumFractionDigits: dig, maximumFractionDigits: dig }).format(v)
            : number.format(v)
        }
        return String(v)
      })
    }
    if (call === 'when') {
      let ok: boolean
      if (typeof args.cond === 'string' && args.cond.trim()) {
        const env = { ...readDataVars(extractVars(args.cond), context), ...args }
        const res = evaluateExpr(args.cond, env)
        ok = Boolean(res)
      } else {
        ok = Boolean(args.cond)
      }
      return ok ? args.then : args.else
    }
  }
  return undefined
}

function numVal(val: unknown, context: ComponentContext, fallback = 0): number {
  const v = resolveDyn(val, context)
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback
}

function strVal(val: unknown, context: ComponentContext, fallback = ''): string {
  const v = resolveDyn(val, context)
  return v === null || v === undefined ? fallback : String(v)
}

function isTone(value: string): value is Tone {
  return Object.hasOwn(TONE_COLOR, value)
}

function toneKey(val: unknown, context: ComponentContext): Tone {
  const s = strVal(val, context, 'ink')
  return isTone(s) ? s : 'ink'
}

function fillValue(fill: string, tone: Tone, defsId: string): string {
  if (fill === 'none') {return 'none'}
  if (fill === 'solid') {return TONE_COLOR[tone] ?? 'var(--kb-ink)'}
  if (fill === 'soft') {return TONE_SOFT[tone]}
  if (fill === 'hatch' || fill === 'dots' || fill === 'grid' || fill === 'stripe') {
    return `url(#${defsId}-${fill}-${tone})`
  }
  return 'none'
}

function strokeProps(stroke: string, tone: Tone, strokeWidth?: number | null) {
  if (stroke === 'none') {return { stroke: 'none', strokeWidth: 0 }}
  const dash = stroke === 'dashed' ? '6 4' : stroke === 'dotted' ? '2 3' : undefined
  return {
    stroke: TONE_COLOR[tone] ?? 'var(--kb-ink)',
    strokeWidth: strokeWidth ?? 1.75,
    strokeDasharray: dash,
  }
}

/** An agent often centres a heading on the left edge. Such a text moves inside, one that fits stays where it is. */
function textInside(x: number, text: string, size: number, align: string, width: number): number {
  const wide = text.length * size * 0.58
  const left = align === 'start' ? x : align === 'end' ? x - wide : x - wide / 2
  if (left < 4) {return x + 4 - left}
  return x - Math.min(Math.max(0, left + wide - (width - 4)), left - 4)
}

function renderSceneElements(
  elements: ReadonlyArray<SceneElement>,
  context: ComponentContext,
  defsId: string,
  edit?: (id: string, value: unknown, path: string) => void,
  prefix = 'e',
  /** Unknown inside a group: it has its own coordinates. */
  width?: number,
): Array<ReactNode> {
  return elements.map((el, idx) => {
    const key = `${prefix}-${idx}`
    if (el.visible !== null && el.visible !== undefined && resolveDyn(el.visible, context) === false) {return null}
    const op = el.opacity !== null && el.opacity !== undefined ? Math.min(Math.max(numVal(el.opacity, context, 1), 0), 1) : undefined

    if (el.shape === 'group') {
      const g = el
      const parts: Array<string> = []
      const tx = g.tx !== null && g.tx !== undefined ? numVal(g.tx, context, 0) : 0
      const ty = g.ty !== null && g.ty !== undefined ? numVal(g.ty, context, 0) : 0
      if (tx || ty) {parts.push(`translate(${tx} ${ty})`)}
      const rot = g.rotate !== null && g.rotate !== undefined ? numVal(g.rotate, context, 0) : 0
      if (rot) {
        const ox = g.originX !== null && g.originX !== undefined ? numVal(g.originX, context, 0) : 0
        const oy = g.originY !== null && g.originY !== undefined ? numVal(g.originY, context, 0) : 0
        parts.push(ox || oy ? `rotate(${rot} ${ox} ${oy})` : `rotate(${rot})`)
      }
      const sc = g.scale !== null && g.scale !== undefined ? numVal(g.scale, context, 1) : 1
      if (sc !== 1) {parts.push(`scale(${sc})`)}
      return <g key={key} transform={parts.join(' ') || undefined} opacity={op}>
        {renderSceneElements(g.elements, context, defsId, edit, key)}
      </g>
    }

    const leaf = el
    const tone = toneKey(leaf.tone, context)
    const onSelect = 'onSelect' in leaf ? leaf.onSelect : undefined
    let selected = false
    if (onSelect) {
      try {
        selected = getValue(context.dataContext.dataModel.getSignal(onSelect.path)) === onSelect.value
      } catch {
        selected = false
      }
    }
    const activate = () => {
      if (!onSelect) {return}
      edit?.(controlId(context),onSelect.value,onSelect.path)
      context.dataContext.set(onSelect.path, onSelect.value)
    }
    const interactiveProps = onSelect ? {
      className: 'cv-scene-hit',
      role: 'button' as const,
      tabIndex: 0,
      'data-selected': selected ? 'true' : undefined,
      'aria-pressed': selected,
      'aria-label': oneLine(resolveDyn('label' in leaf ? leaf.label : 'text' in leaf ? leaf.text : '',context))
        || oneLine(onSelect.value) || leaf.shape+' '+(idx+1),
      onClick: activate,
      onKeyDown: (e: KeyboardEvent<SVGElement>) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          activate()
        }
      },
    } : {}

    if (leaf.shape === 'text') {
      const at = numVal(leaf.x, context)
      const y = numVal(leaf.y, context)
      const text = oneLine(resolveDyn(leaf.text, context))
      const size = leaf.size === 'lg' ? 16 : leaf.size === 'sm' ? 11.5 : 13.5
      const align = leaf.align ?? 'middle'
      const x = width === undefined ? at : textInside(at, text, size, align, width)
      return <text key={key} x={x} y={y} textAnchor={align}
        fill={TONE_COLOR[tone]} opacity={op}
        fontSize={size}
        fontWeight={leaf.weight === 'bold' ? 650 : 450}
        {...interactiveProps}>{text}</text>
    }

    if (leaf.shape === 'line') {
      const x1 = numVal(leaf.x1, context), y1 = numVal(leaf.y1, context)
      const x2 = numVal(leaf.x2, context), y2 = numVal(leaf.y2, context)
      const st = strokeProps(strVal(leaf.stroke, context, 'solid'), tone, leaf.strokeWidth)
      const arrow = leaf.arrow ?? 'none'
      const lbl = leaf.label !== null && leaf.label !== undefined ? oneLine(resolveDyn(leaf.label, context)) : ''
      const lineEl = <line x1={x1} y1={y1} x2={x2} y2={y2} {...st} opacity={lbl ? undefined : op}
        markerStart={arrow === 'start' || arrow === 'both' ? `url(#${defsId}-arr-${tone})` : undefined}
        markerEnd={arrow === 'end' || arrow === 'both' ? `url(#${defsId}-arr-${tone})` : undefined} />
      if (!lbl) {return <Fragment key={key}>{lineEl}</Fragment>}
      return <g key={key} opacity={op}>
        {lineEl}
        <text x={(x1 + x2) / 2} y={(y1 + y2) / 2 - 6} textAnchor="middle" className="cv-scene-lbl cv-scene-line-lbl">{lbl}</text>
      </g>
    }

    const fill = fillValue(strVal(leaf.fill, context, 'none'), tone, defsId)
    const baseW = selected ? Math.max(leaf.strokeWidth ?? 1.75, 2.75) : leaf.strokeWidth
    const st = strokeProps(strVal(leaf.stroke, context, 'solid'), tone, baseW)

    if (leaf.shape === 'circle') {
      const cx = numVal(leaf.cx, context), cy = numVal(leaf.cy, context), r = Math.max(0, numVal(leaf.r, context))
      const lbl = leaf.label !== null && leaf.label !== undefined ? oneLine(resolveDyn(leaf.label, context)) : ''
      return <g key={key} opacity={op} {...interactiveProps}>
        <circle cx={cx} cy={cy} r={r} fill={fill} {...st} />
        {lbl && <SceneLabel x={cx} y={cy} text={lbl} maxWidth={r * 1.65} maxHeight={r * 1.5} />}
      </g>
    }
    if (leaf.shape === 'ellipse') {
      const cx = numVal(leaf.cx, context), cy = numVal(leaf.cy, context)
      const rx = Math.max(0, numVal(leaf.rx, context)), ry = Math.max(0, numVal(leaf.ry, context))
      const lbl = leaf.label !== null && leaf.label !== undefined ? oneLine(resolveDyn(leaf.label, context)) : ''
      return <g key={key} opacity={op} {...interactiveProps}>
        <ellipse cx={cx} cy={cy} rx={rx} ry={ry} fill={fill} {...st} />
        {lbl && <SceneLabel x={cx} y={cy} text={lbl} maxWidth={rx * 1.65} maxHeight={ry * 1.5} />}
      </g>
    }
    if (leaf.shape === 'rect') {
      const x = numVal(leaf.x, context), y = numVal(leaf.y, context)
      const w = Math.max(0, numVal(leaf.width, context)), h = Math.max(0, numVal(leaf.height, context))
      const rx = leaf.rx !== null && leaf.rx !== undefined ? Math.max(0, numVal(leaf.rx, context)) : 0
      const lbl = leaf.label !== null && leaf.label !== undefined ? oneLine(resolveDyn(leaf.label, context)) : ''
      return <g key={key} opacity={op} {...interactiveProps}>
        <rect x={x} y={y} width={w} height={h} rx={rx} fill={fill} {...st} />
        {lbl && <SceneLabel x={x + w / 2} y={y + h / 2} text={lbl} maxWidth={w - 12} maxHeight={h - 8} />}
      </g>
    }
    if (leaf.shape === 'polyline') {
      const pts = leaf.points.map(([px, py]) => `${numVal(px, context)},${numVal(py, context)}`).join(' ')
      return <polyline key={key} points={pts} fill={fill} {...st} opacity={op} strokeLinejoin="round" strokeLinecap="round" {...interactiveProps} />
    }
    if (leaf.shape === 'polygon') {
      const pts = leaf.points.map(([px, py]) => `${numVal(px, context)},${numVal(py, context)}`).join(' ')
      const coords = leaf.points.map(([px, py]) => [numVal(px, context), numVal(py, context)] as const)
      const cx = coords.reduce((s, p) => s + p[0], 0) / Math.max(1, coords.length)
      const cy = coords.reduce((s, p) => s + p[1], 0) / Math.max(1, coords.length)
      const xs = coords.map(p => p[0])
      const ys = coords.map(p => p[1])
      const bw = (Math.max(...xs) - Math.min(...xs)) * 0.72
      const bh = (Math.max(...ys) - Math.min(...ys)) * 0.72
      const lbl = leaf.label !== null && leaf.label !== undefined ? oneLine(resolveDyn(leaf.label, context)) : ''
      return <g key={key} opacity={op} {...interactiveProps}>
        <polygon points={pts} fill={fill} {...st} strokeLinejoin="round" />
        {lbl && <SceneLabel x={cx} y={cy} text={lbl} maxWidth={bw} maxHeight={bh} />}
      </g>
    }
    if (leaf.shape === 'path') {
      const d = strVal(leaf.d, context, '')
      if (!d || !isSafeSvgPath(d)) {return null}
      return <path key={key} d={d} fill={fill} {...st} opacity={op} strokeLinejoin="round" strokeLinecap="round" {...interactiveProps} />
    }
    if (leaf.shape === 'curve') {
      const t0 = leaf.tMin ?? 0, t1 = leaf.tMax ?? 1, n = leaf.samples ?? 64
      const vars = [...new Set([...extractVars(leaf.xExpr), ...extractVars(leaf.yExpr)])].filter(v => v !== 't')
      const env = readDataVars(vars, context)
      let d = ''
      let open = false
      for (let i = 0; i < n; i++) {
        const t = t0 + (t1 - t0) * i / (n - 1)
        const xv = evaluateExpr(leaf.xExpr, { ...env, t })
        const yv = evaluateExpr(leaf.yExpr, { ...env, t })
        if (typeof xv === 'number' && typeof yv === 'number' && Number.isFinite(xv) && Number.isFinite(yv)) {
          d += `${open ? 'L' : 'M'}${xv.toFixed(1)} ${yv.toFixed(1)}`
          open = true
        } else {
          open = false
        }
      }
      if (leaf.closed && d) {d += 'Z'}
      if (!d) {return null}
      return <path key={key} d={d} fill={fill} {...st} opacity={op} strokeLinejoin="round" strokeLinecap="round" {...interactiveProps} />
    }
    return null
  })
}

const TONES = Object.keys(TONE_COLOR).filter(isTone)
const sceneElements = z.array(sceneElementSchema)

function Scene({ props, context }: Parameters<View<'Scene'>>[0]) {
  const local = useContext(LocalCanvas)
  const defsId = useId().replaceAll(':', '')
  const width = props.width ?? 600
  const height = props.height ?? 320
  const elements = useMemo(() => sceneElements.parse(props.elements), [props.elements])
  const title = props.title !== null && props.title !== undefined ? oneLine(props.title) : ''

  const renderedSignal = useMemo(
    () => computed(() => renderSceneElements(elements, context, defsId, local?.edit, 'e', width)),
    [elements, context, defsId, local, width],
  )
  const nodes = useSignalValue(renderedSignal)

  return <figure className="cv-scene" data-control={controlId(context)}>
    {title && <figcaption><Formatted inline text={title} /></figcaption>}
    <svg viewBox={`0 0 ${width} ${height}`} role="group" aria-label={title || 'Canvas illustration'}>
      <defs>
        <pattern id={`${defsId}-scene-grid`} width={24} height={24} patternUnits="userSpaceOnUse">
          <path d="M 24 0 L 0 0 0 24" fill="none" stroke="var(--kb-line)" strokeWidth="1" />
        </pattern>
        {TONES.map(t => {
          const c = TONE_COLOR[t]
          const soft = TONE_SOFT[t]
          return <Fragment key={t}>
            <marker id={`${defsId}-arr-${t}`} viewBox="0 0 10 10" refX={8} refY={5}
              markerWidth={6} markerHeight={6} orient="auto-start-reverse">
              <path d="M 1 1.5 L 9 5 L 1 8.5 z" fill={c} />
            </marker>
            <pattern id={`${defsId}-hatch-${t}`} width={7} height={7} patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
              <rect width={7} height={7} fill={soft} />
              <line x1={0} y1={0} x2={0} y2={7} stroke={c} strokeWidth={1.6} />
            </pattern>
            <pattern id={`${defsId}-stripe-${t}`} width={6} height={6} patternUnits="userSpaceOnUse">
              <rect width={6} height={6} fill={soft} />
              <line x1={0} y1={0} x2={0} y2={6} stroke={c} strokeWidth={1.5} />
            </pattern>
            <pattern id={`${defsId}-dots-${t}`} width={6} height={6} patternUnits="userSpaceOnUse">
              <rect width={6} height={6} fill={soft} />
              <circle cx={3} cy={3} r={1.25} fill={c} />
            </pattern>
            <pattern id={`${defsId}-grid-${t}`} width={8} height={8} patternUnits="userSpaceOnUse">
              <rect width={8} height={8} fill={soft} />
              <path d="M 8 0 L 0 0 0 8" fill="none" stroke={c} strokeWidth={1} />
            </pattern>
          </Fragment>
        })}
      </defs>
      {props.grid && <rect x={0} y={0} width={width} height={height} fill={`url(#${defsId}-scene-grid)`} />}
      {nodes}
    </svg>
  </figure>
}

function Divider() {
  return <hr className="cv-hr" />
}

function make<K extends Name>(name: K, View: View<K>) {
  const Render = View
  return createComponentImplementation({ name, schema: z.object(api[name]).strict() },
    ({ props, buildChild, context }) => {
      if (props.visible === false) {return null}
      return <Render props={props} build={buildChild} context={context} />
    })
}

export const catalog = new Catalog(CATALOG_ID, '1.0', [
  make('Column', Column), make('Row', Row), make('Card', Card), make('Tabs', Tabs), make('Divider', Divider),
  make('Text', Text), make('List', List), make('Table', Table), make('Chart', Chart), make('Stat', Stat),
  make('Slider', Slider), make('Choice', Choice), make('Toggle', Toggle), make('Scene', Scene),
], [calcFn, formatFn, whenFn])
