import { expect, it } from 'vitest'
import { canCheck, plot } from './positions'
import type { Work } from './positions'

function work(id: number, year: number | null = null): Work {
  return {
    id: String(id), title: 'Paper ' + id, kind: 'lib', weight: 1,
    createdAt: new Date(Date.UTC(2024, 0, id + 1)).toISOString(),
    publication: { year, date: null, precision: year === null ? 'unknown' : 'year', origin: 'unknown', evidence_url: null },
  }
}

it('uses the addition dates for all works when fewer than three publication dates are known', () => {
  const rows = [work(1, 2024), work(2, 2020), work(3), work(4)]
  const chart = plot(rows)
  expect(chart.added).toBe(true)
  expect(chart.dots.map(dot => dot.x)).toEqual([46, 46 + 560 / 3, 46 + 1120 / 3, 606])
  expect(chart.unknown).toEqual(rows.slice(2))
  expect(plot(Array.from({ length: 103 }, (_, i) => work(i))).dots).toHaveLength(103)
})

it('keeps the two axes at the same height and the date range in its own place', () => {
  const rows = [work(1, 1859), work(2, 2000), work(3, 2016), work(4)]
  const range = work(5, 2015)
  range.publication.year_end = 2021
  const chart = plot([...rows, range])
  expect(chart.added).toBe(false)
  expect(chart.dots).toHaveLength(5)
  expect(chart.dots[0]?.x).toBe(46)
  expect(chart.dots.find(dot => dot.item.id === '4')?.x).toBe(684)
  expect(new Set(chart.dots.map(dot => dot.y)).size).toBe(1)
  const band = chart.dots.find(dot => dot.item === range)
  expect(band?.end).toBeGreaterThan(band?.x ?? Infinity)
})

it('shows up to 60 individual marks on the shelf and keeps its complete list above that limit', () => {
  const rows = [work(1, 2000), work(2, 2001), work(3, 2002)]
  const shelf = Array.from({length:60}, (_, i) => work(i + 4))
  const chart = plot([...rows, ...shelf])
  expect(chart.dots).toHaveLength(63)
  expect(Math.max(...chart.dots.map(dot => dot.x))).toBeLessThan(848)
  const crowded = plot([...rows, ...shelf, work(64)])
  expect(crowded.dots).toHaveLength(3)
  expect(crowded.unknown).toHaveLength(61)
})

it('only offers a date search on unknown, unconfirmed materials last checked at least 30 days ago', () => {
  const date = work(1).publication
  const now = Date.parse('2026-01-31T12:00:00Z')
  expect(canCheck(date, now)).toBe(true)
  expect(canCheck({ ...date, checked_at: '2026-01-01T12:00:00Z' }, now)).toBe(true)
  expect(canCheck({ ...date, checked_at: '2026-01-01T12:00:01Z' }, now)).toBe(false)
  expect(canCheck({ ...date, origin: 'user' }, now)).toBe(false)
  expect(canCheck(work(2, 2020).publication, now)).toBe(false)
})
