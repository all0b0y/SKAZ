import type { KbPublicationDate } from '../types'

export interface Work {
  id: string
  title: string
  kind: 'lib' | 'find'
  createdAt: string
  publication: KbPublicationDate
  weight: number
}

export interface Dot {
  item: Work
  x: number
  y: number
  end?: number
  shelf?: boolean
}

export function canCheck(date: KbPublicationDate, now: number) {
  if (date.year !== null || date.origin === 'user') {return false}
  const last = Date.parse(date.checked_at ?? '')
  return !Number.isFinite(last) || now - last >= 30 * 86_400_000
}

export function dateLabel(date: KbPublicationDate) {
  if (date.year === null) {return 'no date found'}
  if (date.year_end && date.year_end > date.year) {return date.year + '–' + date.year_end}
  if (!date.guess) {return String(date.year)}
  return 'about ' + date.year + (date.origin === 'text' ? ', guessed from the text' : date.origin === 'file' ? ', guessed from the file' : '')
}

const format = new Intl.DateTimeFormat('en-GB', { year: 'numeric', month: 'short', day: 'numeric' })

// R054 H1. The narrow part before 1990 extends to the earliest known work.
export function plot(items: ReadonlyArray<Work>) {
  const unknown = items.filter(item => item.publication.year === null)
  const added = items.length - unknown.length < 3
  const dates = new Set<number>()
  let peak = 1, earliest = 1880, latest = 2026
  for (const item of items) {
    peak = Math.max(peak, item.weight)
    const { year, year_end } = item.publication
    if (year !== null) {
      earliest = Math.min(earliest, year)
      latest = Math.max(latest, year_end ?? year)
    }
    const timestamp = Date.parse(item.createdAt)
    if (added && Number.isFinite(timestamp)) {dates.add(timestamp)}
  }
  const yearX = (year: number) => 46 + (year <= 1990
    ? (year - earliest) / (1990 - earliest) * .18 : .18 + (year - 1990) / (latest - 1990) * .82) * 560
  const ordered = Array.from(dates).sort((a, b) => a - b)
  const first = ordered[0] ?? 0, last = ordered.at(-1) ?? first
  const timeX = (ms: number) => last === first ? 326 : 46 + 560 * (ms - first) / (last - first)
  const ticks: Array<{x: number; text: string}> = []
  for (const value of added ? ordered : [earliest < 1880 ? earliest : 1885, 1990, 2000, 2010, 2020, latest]) {
    const x = added ? timeX(value) : yearX(value)
    const previous = ticks.at(-1)
    if (previous && x - previous.x < (added ? 104 : 42)) {continue}
    const text = added ? format.format(value) : String(value)
    if (previous?.text !== text) {ticks.push({ x, text })}
  }

  const dots: Array<Dot> = []
  const shelf: Array<Work> = []
  const y = (item: Work) => 206 - item.weight / peak * 170
  for (const item of items) {
    const { year, year_end } = item.publication
    const ms = Date.parse(item.createdAt)
    if (added && Number.isFinite(ms)) {dots.push({ item, x: timeX(ms), y: y(item) })}
    else if (!added && year !== null) {
      dots.push({ item, x: yearX(year), y: y(item), end: year_end && year_end > year ? yearX(year_end) : undefined })
    } else {shelf.push(item)}
  }
  if (shelf.length <= 60) {
    const step = Math.min(24, 144 / Math.max(1, shelf.length - 1))
    shelf.forEach((item, i) => dots.push({ item, x: 684 + i * step, y: y(item), shelf: true }))
  }
  return { added, ticks, dots, unknown }
}
