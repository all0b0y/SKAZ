import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import type { ReactNode } from 'react'
import type { KbCanvasBlock } from '../../types'
import Rich from '../../shared/rich'
import { LiveCanvas, ReadyCanvas } from '.'
import { componentsOf, readValues, splitCanvas } from './messages'
import { Draft } from './schema'
import { sortRows } from './catalog'

vi.mock('../../shared/markdown', async load => ({ ...await load<{ prepareMarkdown: () => void }>(),
  Formatted: (props: { text: string; marks?: ReadonlyArray<ReactNode>; inline?: boolean }) => <Rich {...props} inline={props.inline ?? false} /> }))

const line = (...components: Array<Record<string, unknown>>) => JSON.stringify({ updateComponents: { components } })
const ids = (draft: Draft) => draft.tree().map(c => c.id)

it('cuts canvas fences out of prose, keeps an open one to the end and holds back a label still being written', () => {
  expect(splitCanvas('Before\n```skaz-canvas\n{"a":1}\n```\n⟦m:mat-a:1|x⟧ after')).toEqual([
    { kind: 'text', text: 'Before' },
    { kind: 'canvas', body: '{"a":1}', closed: true },
    { kind: 'text', text: '⟦m:mat-a:1|x⟧ after' },
  ])
  expect(splitCanvas('Intro\n```skaz-canvas\n{"a":')).toEqual([
    { kind: 'text', text: 'Intro' }, { kind: 'canvas', body: '{"a":', closed: false }])
  expect(splitCanvas('Intro\n```skaz-ca')).toEqual([{ kind: 'text', text: 'Intro' }, { kind: 'canvas', body: '', closed: false }])
  expect(splitCanvas('```ts\nconst a = 1\n```')).toEqual([{ kind: 'text', text: '```ts\nconst a = 1\n```' }])
})

it('reads only complete JSON values, one per line or pretty-printed, and skips a broken line', () => {
  const body = line({ id: 'root', component: 'Divider' }) + '\nnot json\n{\n  "updateComponents": {"components": []}\n}\n{"updateComp'
  const { values, next } = readValues(body)
  expect(values).toHaveLength(2)
  expect(body.slice(next)).toBe('{"updateComp')
  expect(readValues('{"broken": }\n' + line({ id: 'x', component: 'Divider' })).values).toHaveLength(1)
  expect(componentsOf([{ updateDataModel: { value: 1 } }, { createSurface: {} }, JSON.parse(line({ id: 'a' }))])).toEqual([{ id: 'a' }])
})

it('draws from root with each component in one place, leaving out cycles, invalid data and children not here yet', () => {
  const draft = new Draft()
  draft.add([{ id: 'root', component: 'Column', children: ['a', 'later', 'b', 'a'] }])
  expect(ids(draft)).toEqual([])
  draft.add([
    { id: 'a', component: 'Card', child: 'root' },
    { id: 'b', component: 'Text', text: { '@path': '/x' } },
  ])
  // A card whose only child is an ancestor has nothing to show.
  expect(ids(draft)).toEqual([])
  draft.add([{ id: 'later', component: 'Stat', value: '4 ms', label: 'Raft', '@accessibility': { label: 'x' }, weight: 1 }])
  expect(draft.tree()).toEqual([
    { id: 'root', component: 'Column', children: ['later'] },
    { id: 'later', component: 'Stat', value: '4 ms', label: 'Raft' },
  ])
  draft.add([{ id: 'a', component: 'Text', text: 'Now valid' }, { id: 'b', component: 'Button', label: 'no' }])
  expect(ids(draft)).toEqual(['root', 'a', 'later'])
  const deep = new Draft()
  deep.add(Array.from({ length: 10 }, (_, i) => ({ id: i ? 'c' + i : 'root', component: 'Column', children: ['c' + (i + 1)] })))
  deep.add([{ id: 'c10', component: 'Divider' }, { id: 'c7', component: 'Divider' }])
  expect(ids(deep)).toEqual(['root', 'c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7'])
})

it('rejects tables and charts whose rows or series do not match their headings', () => {
  const draft = new Draft()
  draft.add([
    { id: 'root', component: 'Column', children: ['t', 'c', 'ok'] },
    { id: 't', component: 'Table', columns: ['A', 'B'], rows: [['x']] },
    { id: 'c', component: 'Chart', labels: ['a', 'b'], series: [{ name: 's', values: [1] }] },
    { id: 'ok', component: 'Chart', labels: ['a', 'b'], series: [{ name: 's', values: [1, null] }] },
  ])
  expect(ids(draft)).toEqual(['root', 'ok'])
})

it('sorts table rows by a column in both directions with empty cells last', () => {
  const rows = [['b', 2], ['a', null], ['c', 10]]
  expect(sortRows(rows, { index: 1, ascending: true }).map(r => r.cells[0])).toEqual(['b', 'c', 'a'])
  expect(sortRows(rows, { index: 1, ascending: false }).map(r => r.cells[0])).toEqual(['c', 'b', 'a'])
  expect(sortRows([['Item 10'], ['Item 2']], { index: 0, ascending: true }).map(r => r.cells[0])).toEqual(['Item 2', 'Item 10'])
})

const block: KbCanvasBlock = { kind: 'canvas', title: null, components: [
  { id: 'root', component: 'Column', children: ['head', 'tabs'] },
  { id: 'head', component: 'Text', variant: 'title', text: 'Write **latency**' },
  { id: 'tabs', component: 'Tabs', tabs: [{ title: 'Numbers', child: 'nums' }, { title: 'Chart', child: 'chart' }, { title: 'Trend', child: 'trend' }] },
  { id: 'nums', component: 'Table', columns: ['Protocol', 'ms'], rows: [['Paxos', 8.4], ['Raft', 4], ['Multi-Paxos', 4.4]] },
  { id: 'chart', component: 'Chart', variant: 'bar', unit: 'ms', labels: ['Paxos', 'Raft'], series: [{ name: 'p50', values: [8.4, 4] }, { name: 'p99', values: [20, null] }] },
  { id: 'trend', component: 'Chart', variant: 'line', labels: ['Mon', 'Tue', 'Wed'], series: [{ name: 'Load', values: [1, null, 3] }] },
] }

it('draws a checked canvas with the official renderer: tabs, a sortable table, a chart with toggled series', async () => {
  const { container } = render(<ReadyCanvas block={block} />)
  expect(container.querySelector('h4.cv-title strong')?.textContent).toBe('latency')
  const cells = () => [...container.querySelectorAll('tbody tr')].map(row => row.firstElementChild?.textContent)
  expect(cells()).toEqual(['Paxos', 'Raft', 'Multi-Paxos'])
  fireEvent.click(screen.getByRole('button', { name: 'ms' }))
  expect(cells()).toEqual(['Raft', 'Multi-Paxos', 'Paxos'])
  fireEvent.click(screen.getByRole('tab', { name: 'Chart' }))
  expect(screen.getByRole('tab', { name: 'Chart' }).getAttribute('aria-selected')).toBe('true')
  expect(container.querySelector('table')).toBeNull()
  expect(container.querySelectorAll('.cv-bar')).toHaveLength(4)
  expect(container.querySelector('.cv-bar[data-s="1"] i[hidden]')).not.toBeNull()
  const legend = container.querySelector('.cv-leg') as HTMLElement
  fireEvent.click(within(legend).getByRole('button', { name: 'p99' }))
  expect(within(legend).getByRole('button', { name: 'p99' }).getAttribute('aria-pressed')).toBe('false')
  expect(container.querySelectorAll('.cv-bar')).toHaveLength(2)
  // The last shown series stays.
  fireEvent.click(within(legend).getByRole('button', { name: 'p50' }))
  expect(container.querySelectorAll('.cv-bar')).toHaveLength(2)
  fireEvent.keyDown(screen.getByRole('tab', { name: 'Chart' }), { key: 'ArrowRight' })
  const slider = screen.getByRole('slider')
  // A missing value breaks the line instead of dropping it to zero.
  expect(container.querySelector('.cv-ln path.l')?.getAttribute('d')).toMatch(/^M[\d.]+ [\d.]+M[\d.]+ [\d.]+$/u)
  fireEvent.mouseEnter(container.querySelectorAll('.cv-ln g[data-current], .cv-ln svg > g')[7] as Element)
  fireEvent.focus(slider)
  fireEvent.keyDown(slider, { key: 'End' })
  expect(container.querySelector('.cv-tip')?.textContent).toContain('Wed')
  expect(slider.getAttribute('aria-valuetext')).toBe('Wed, 3')
})

it('draws a canvas while it streams, line by line, without drawing a half-written line', async () => {
  const first = line({ id: 'root', component: 'Column', children: ['head', 'nums'] }, { id: 'head', component: 'Text', variant: 'title', text: 'Latency' })
  const second = line({ id: 'nums', component: 'Row', children: ['s1', 's2'] }, { id: 's1', component: 'Stat', value: '4.0 ms', label: 'Raft' })
  const { container, rerender } = render(<LiveCanvas body={first.slice(0, 30)} closed={false} />)
  expect(container.querySelector('.b54-gh')).not.toBeNull()
  rerender(<LiveCanvas body={first + '\n' + second.slice(0, 50)} closed={false} />)
  expect(container.querySelector('.cv-title')?.textContent).toBe('Latency')
  expect(container.querySelector('.cv-stat')).toBeNull()
  const head = container.querySelector('.cv-title')
  await act(async () => { rerender(<LiveCanvas body={first + '\n' + second + '\n'} closed={false} />) })
  expect(container.querySelector('.cv-stat strong')?.textContent).toBe('4.0 ms')
  // What was drawn stays in place as the canvas grows.
  expect(container.querySelector('.cv-title')).toBe(head)
  rerender(<LiveCanvas body={'{"updateComponents":{"components":[{"id":"root","component":"Button"}]}}'} closed />)
  expect(container.textContent).toBe('This canvas could not be drawn.')
})
