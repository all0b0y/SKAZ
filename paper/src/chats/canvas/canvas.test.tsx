import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import type { ReactNode } from 'react'
import type { KbCanvasBlock } from '../../types'
import Rich from '../../shared/rich'
import { LiveCanvas, ReadyCanvas } from '.'
import { CanvasTurn } from './state'
import { componentsOf, readStreamingPreview, readValues, splitCanvas } from './messages'
import { Draft } from './schema'
import type { JsonObj } from './messages'
import { sortRows } from './catalog'

vi.mock('../../shared/markdown', async load => ({ ...await load<{ prepareMarkdown: () => void }>(),
  Formatted: (props: { text: string; marks?: ReadonlyArray<ReactNode>; inline?: boolean }) => <Rich {...props} inline={props.inline ?? false} /> }))

const line = (...components: Array<JsonObj>) => JSON.stringify({ updateComponents: { components } })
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
    { id: 'b', component: 'Text', text: { '@unknownDirective': '/x' } },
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
  const legend = container.querySelector<HTMLElement>('.cv-leg')
  expect(legend).not.toBeNull()
  if (!legend) {return}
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
  const tickNode = container.querySelectorAll('.cv-ln g[data-current], .cv-ln svg > g')[7]
  expect(tickNode).toBeDefined()
  if (tickNode) {fireEvent.mouseEnter(tickNode)}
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
  expect(container.textContent).toContain('This canvas could not be drawn')
})

it('updates Scene shapes, Stat calc/format, Toggle visibility and formula Chart live from local controls', async () => {
  const interactiveBlock: KbCanvasBlock = {
    kind: 'canvas',
    title: null,
    data_model: { r: 2, showCurve: true, mode: 'a', picked: 'none' },
    components: [
      { id: 'root', component: 'Column', children: ['sl', 'ch', 'tg', 'st', 'sc', 'plot'] },
      { id: 'sl', component: 'Slider', label: 'Radius', value: { '@path': '/r' }, min: 1, max: 10, step: 1, unit: 'cm' },
      { id: 'ch', component: 'Choice', label: 'Mode', value: { '@path': '/mode' }, options: [{ label: 'Alpha', value: 'a' }, { label: 'Beta', value: 'b' }] },
      { id: 'tg', component: 'Toggle', label: 'Show curve', value: { '@path': '/showCurve' } },
      { id: 'st', component: 'Stat', value: { '@call': 'format', args: { template: '{v} cm', v: { '@call': 'calc', args: { expr: 'r * 2' } } } }, label: { '@path': '/picked' } },
      {
        id: 'sc',
        component: 'Scene',
        width: 300,
        height: 200,
        title: 'Interactive sphere',
        elements: [
          {
            shape: 'circle', cx: 150, cy: 100,
            r: { '@call': 'calc', args: { expr: 'r * 10' } },
            tone: 'accent', fill: 'hatch', label: 'Sphere',
            onSelect: { path: '/picked', value: 'sphere' },
          },
          {
            shape: 'curve', xExpr: '20 + t * 260', yExpr: '100 - r * 5 * sin(t * pi)',
            tMin: 0, tMax: 1, samples: 12, visible: { '@path': '/showCurve' },
          },
        ],
      },
      {
        id: 'plot',
        component: 'Chart',
        variant: 'plot',
        xRange: [0, 4],
        samples: 12,
        series: [{ name: 'f(x)', expr: 'r * x' }],
      },
    ],
  }

  const { container } = render(<ReadyCanvas block={interactiveBlock} />)
  const circle = () => container.querySelector('.cv-scene g > circle')!
  expect(circle().getAttribute('r')).toBe('20')
  expect(container.querySelector('.cv-stat strong')?.textContent).toBe('4 cm')
  expect(container.querySelectorAll('.cv-scene svg > path')).toHaveLength(1)

  const rangeInput = within(container).getByRole('slider', {name: /Radius/u})
  await act(async () => { fireEvent.change(rangeInput, { target: { value: '5' } }) })
  expect(circle().getAttribute('r')).toBe('50')
  expect(container.querySelector('.cv-stat strong')?.textContent).toBe('10 cm')

  await act(async () => { fireEvent.click(screen.getByRole('radio', { name: 'Beta' })) })
  expect(screen.getByRole('radio', { name: 'Beta' }).getAttribute('aria-checked')).toBe('true')

  await act(async () => { fireEvent.click(container.querySelector('.cv-scene-hit')!) })
  expect(container.querySelector('.cv-stat span')?.textContent).toBe('sphere')

  await act(async () => { fireEvent.click(screen.getByRole('switch', { name: 'Show curve' })) })
  expect(container.querySelectorAll('.cv-scene svg > path')).toHaveLength(0)
})

it('preserves user slider changes while LiveCanvas streams subsequent updateComponents lines', async () => {
  const dm = JSON.stringify({ updateDataModel: { path: '/', value: { k: 2 } } })
  const l1 = line(
    { id: 'root', component: 'Column', children: ['sl', 'st'] },
    { id: 'sl', component: 'Slider', label: 'Gain', value: { '@path': '/k' }, min: 1, max: 10, step: 1 },
    { id: 'st', component: 'Stat', value: { '@call': 'format', args: { template: '{k}x' } }, label: 'Factor' },
  )
  const l2 = line(
    { id: 'root', component: 'Column', children: ['sl', 'st', 'note'] },
    { id: 'note', component: 'Text', variant: 'caption', text: 'Streamed caption' },
  )
  const { container, rerender } = render(<LiveCanvas body={dm + '\n' + l1 + '\n'} closed={false} />)
  expect(container.querySelector('.cv-stat strong')?.textContent).toBe('2x')
  const slider = within(container).getByRole('slider')
  await act(async () => { fireEvent.change(slider, { target: { value: '7' } }) })
  expect(container.querySelector('.cv-stat strong')?.textContent).toBe('7x')

  await act(async () => { rerender(<LiveCanvas body={dm + '\n' + l1 + '\n' + l2 + '\n'} closed={false} />) })
  expect(container.querySelector('.cv-cap')?.textContent).toBe('Streamed caption')
  expect(container.querySelector('.cv-stat strong')?.textContent).toBe('7x')
})

it('scales line charts to data without forcing zero and renders inline formatting in List and Table', () => {
  const tightBlock: KbCanvasBlock = {
    kind: 'canvas',
    title: null,
    components: [
      { id: 'root', component: 'Column', children: ['ln', 'ls', 'tb'] },
      { id: 'ln', component: 'Chart', variant: 'line', labels: ['T1', 'T2', 'T3'], series: [{ name: 'Temp', values: [98.1, 98.5, 98.9] }] },
      { id: 'ls', component: 'List', items: ['**Bold** item'] },
      { id: 'tb', component: 'Table', columns: ['**Col**'], rows: [['*Cell*']] },
    ],
  }
  const { container } = render(<ReadyCanvas block={tightBlock} />)
  const tickLabels = [...container.querySelectorAll('.cv-ln svg text')].slice(0, 5).map(n => Number(n.textContent))
  expect(Math.min(...tickLabels)).toBeGreaterThan(95)
  expect(container.querySelector('.cv-list strong')?.textContent).toBe('Bold')
  expect(container.querySelector('tbody em')?.textContent).toBe('Cell')
})

it('rejects disallowed calls, actions and unsafe SVG paths in Draft', () => {
  const draft = new Draft()
  draft.add([
    { id: 'root', component: 'Column', children: ['ok', 'badCall', 'badPath', 'badExpr'] },
    { id: 'ok', component: 'Divider' },
    { id: 'badCall', component: 'Text', text: { '@call': 'openUrl', args: { url: 'https://x' } } },
    { id: 'badPath', component: 'Scene', elements: [{ shape: 'path', d: 'javascript:alert(1)' }] },
    { id: 'badExpr', component: 'Chart', variant: 'plot', xRange: [0, 1], series: [{ name: 's', expr: 'alert(1)' }] },
  ])
  expect(ids(draft)).toEqual(['root', 'ok'])
})

it('repairs transposed trailing brackets on completed JSONL lines while waiting on unclosed lines', () => {
  const brokenLine = '{"updateComponents":{"components":[{"id":"tabs","component":"Tabs","tabs":[{"title":"A","child":"t1"}]}}]'
  const partial = '{"updateComponents":{"components":[{"id":"t1"'
  const { values } = readValues(brokenLine + '\n' + partial)
  expect(values).toHaveLength(1)
  expect(componentsOf(values)).toHaveLength(1)
})

it('renders backend-serialized Scene and Chart components containing null optional fields', () => {
  const serialized: KbCanvasBlock = {
    kind: 'canvas',
    title: null,
    components: [
      { id: 'root', component: 'Column', children: ['sc'] },
      {
        id: 'sc',
        component: 'Scene',
        width: 600,
        height: 280,
        title: null,
        grid: false,
        elements: [
          {
            shape: 'rect', x: 70, y: 20, width: 120, height: 30, rx: null,
            label: 'Client', tone: 'accent', fill: 'soft', stroke: 'solid',
            strokeWidth: null, opacity: null, visible: null, onSelect: null,
          },
          {
            shape: 'line', x1: 130, y1: 90, x2: 470, y2: 90, arrow: 'end',
            tone: 'accent', stroke: 'solid', strokeWidth: 2, opacity: null, visible: null,
          },
          {
            shape: 'text', x: 300, y: 82, text: '1. SYN', align: 'middle',
            size: 'sm', weight: 'normal', tone: 'accent', opacity: null, visible: null, onSelect: null,
          },
        ],
      },
    ],
  }
  const { container } = render(<ReadyCanvas block={serialized} />)
  expect(container.querySelectorAll('.cv-scene')).toHaveLength(1)
  expect(container.querySelectorAll('.cv-scene g > rect')).toHaveLength(1)
  expect(container.querySelectorAll('.cv-scene svg > line')).toHaveLength(1)
  expect(container.textContent).toContain('Client')
  expect(container.textContent).toContain('1. SYN')
})

it('renders completed components stage by stage while holding incomplete trailing Scene inside the drafting veil', async () => {
  const chunk1 = '{"updateComponents":{"components":[{"id":"root","component":"Column","children":["head","st","sc"]},{"id":"head","component":"Text","variant":"title","text":"LLM Architecture"},{"id":"st","component'
  expect(readStreamingPreview(chunk1)).toHaveLength(2)
  const { container, rerender } = render(<LiveCanvas body={chunk1} closed={false} />)
  expect(container.querySelector('.cv-title')?.textContent).toBe('LLM Architecture')
  expect(container.querySelector('.cv-veil-tail')?.textContent).toContain('Composing next block')

  const chunk2 = '{"updateComponents":{"components":[{"id":"root","component":"Column","children":["head","st","sc"]},{"id":"head","component":"Text","variant":"title","text":"LLM Architecture"},{"id":"st","component":"Stat","value":"32K","label":"Context"},{"id":"sc","component":"Scene","width":400,"height":200,"elements":[{"shape":"rect","x":20,"y":20,"width":100,"height":40,"label":"Tokens"},{"shape":"text","x":300'
  await act(async () => { rerender(<LiveCanvas body={chunk2} closed={false} />) })
  expect(container.querySelector('.cv-stat strong')?.textContent).toBe('32K')
  expect(container.querySelectorAll('.cv-scene')).toHaveLength(0)

  const complete = '{"updateComponents":{"components":[{"id":"root","component":"Column","children":["head","st","sc"]},{"id":"head","component":"Text","variant":"title","text":"LLM Architecture"},{"id":"st","component":"Stat","value":"32K","label":"Context"},{"id":"sc","component":"Scene","width":400,"height":200,"elements":[{"shape":"rect","x":20,"y":20,"width":100,"height":40,"label":"Tokens"},{"shape":"circle","cx":200,"cy":40,"r":18},{"shape":"text","x":300,"y":44,"text":"Heads"}]}]}}'
  await act(async () => { rerender(<LiveCanvas body={complete} closed />) })
  expect(container.querySelector('.cv-veil-tail')).toBeNull()
  expect(container.querySelectorAll('.cv-scene')).toHaveLength(1)
  expect(container.textContent).toContain('Heads')
})

it('renders optional midpoint labels on Scene lines and keeps valid shapes when one Scene element is invalid', () => {
  const mixed: KbCanvasBlock = {
    kind: 'canvas',
    title: null,
    components: [
      { id: 'root', component: 'Column', children: ['sc', 'badScene'] },
      {
        id: 'sc',
        component: 'Scene',
        width: 400,
        height: 160,
        elements: [
          { shape: 'rect', x: 20, y: 40, width: 80, height: 40, label: 'Input' },
          { shape: 'line', x1: 100, y1: 60, x2: 260, y2: 60, arrow: 'end', label: 'Tokens' },
          { shape: 'path', d: 'javascript:alert(1)' },
        ],
      },
      { id: 'badScene', component: 'Scene', elements: [{ shape: 'path', d: 'javascript:alert(1)' }] },
    ],
  }
  const { container } = render(<ReadyCanvas block={mixed} />)
  expect(container.querySelectorAll('.cv-scene')).toHaveLength(1)
  expect(container.querySelectorAll('.cv-scene g > rect')).toHaveLength(1)
  expect(container.querySelectorAll('.cv-scene g > line')).toHaveLength(1)
  expect(container.textContent).toContain('Input')
  expect(container.textContent).toContain('Tokens')
})

it('keeps a Scene heading inside the picture and leaves one that fits where it is', () => {
  const headings: KbCanvasBlock = { kind: 'canvas', title: null, components: [
    { id: 'root', component: 'Scene', width: 900, height: 200, elements: [
      { shape: 'text', x: 20, y: 28, text: 'CASCADES · сначала малая модель, затем проверка' },
      { shape: 'text', x: 450, y: 60, text: 'In the middle' },
      { shape: 'text', x: 890, y: 90, text: 'A heading at the right edge', align: 'start' },
    ] },
  ] }
  const { container } = render(<ReadyCanvas block={headings} />)
  const [left, middle, right] = [...container.querySelectorAll('.cv-scene text')].map(text => Number(text.getAttribute('x')))
  expect(left).toBeGreaterThan(180)
  expect(middle).toBe(450)
  expect(right).toBeLessThan(690)
})

it('wraps and scales long Scene labels into multi-line tspan elements to fit narrow boxes', () => {
  const narrow: KbCanvasBlock = {
    kind: 'canvas',
    title: null,
    components: [
      { id: 'root', component: 'Column', children: ['sc'] },
      {
        id: 'sc',
        component: 'Scene',
        width: 300,
        height: 120,
        elements: [
          { shape: 'rect', x: 20, y: 20, width: 96, height: 54, label: 'Эмбеддинг + позиция' },
        ],
      },
    ],
  }
  const { container } = render(<ReadyCanvas block={narrow} />)
  const spans = [...container.querySelectorAll('.cv-scene-lbl tspan')]
  expect(spans.length).toBeGreaterThanOrEqual(2)
  const labelText = container.querySelector<SVGTextElement>('.cv-scene-lbl')
  expect(labelText?.textContent).toBe('Эмбеддинг + позиция')
  expect(Number.parseFloat(labelText?.style.fontSize || '13')).toBeLessThanOrEqual(13)
})

it('moves control rows emitted above a Scene into a bottom .cv-deck without .cv-row dividers and keeps toggles interactive', async () => {
  const block: KbCanvasBlock = {
    kind: 'canvas',
    title: null,
    data_model: { syn: true, fin: false, ack: true, data: true },
    components: [
      { id: 'root', component: 'Column', children: ['title', 'r1', 'r2', 'scene', 'cap'] },
      { id: 'title', component: 'Text', variant: 'title', text: 'TCP handshake' },
      { id: 'r1', component: 'Row', children: ['tSyn', 'tAck'] },
      { id: 'r2', component: 'Row', children: ['tData', 'tFin'] },
      { id: 'tSyn', component: 'Toggle', label: 'SYN', value: { '@path': '/syn' } },
      { id: 'tAck', component: 'Toggle', label: 'ACK', value: { '@path': '/ack' } },
      { id: 'tData', component: 'Toggle', label: 'Data', value: { '@path': '/data' } },
      { id: 'tFin', component: 'Toggle', label: 'FIN', value: { '@path': '/fin' } },
      {
        id: 'scene',
        component: 'Scene',
        width: 400,
        height: 180,
        elements: [
          { shape: 'line', x1: 60, y1: 50, x2: 340, y2: 50, arrow: 'end', label: 'SYN', visible: { '@path': '/syn' } },
          { shape: 'line', x1: 340, y1: 110, x2: 60, y2: 110, arrow: 'end', label: 'FIN', visible: { '@path': '/fin' } },
        ],
      },
      { id: 'cap', component: 'Text', variant: 'caption', text: 'Toggle phases below.' },
    ],
  }
  const { container } = render(<ReadyCanvas block={block} />)
  const scene = container.querySelector('.cv-scene')!
  const deck = container.querySelector('.cv-deck')!
  const cap = container.querySelector('.cv-cap')!
  expect(scene.compareDocumentPosition(deck) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  expect(deck.compareDocumentPosition(cap) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  expect(container.querySelectorAll('.cv-row')).toHaveLength(0)
  expect(deck.querySelectorAll('.cv-ctl-pills')).toHaveLength(2)
  expect(container.querySelectorAll('.cv-scene g > line')).toHaveLength(1)
  await act(async () => { fireEvent.click(screen.getByRole('switch', { name: 'FIN' })) })
  expect(container.querySelectorAll('.cv-scene g > line')).toHaveLength(2)
})

it('anchors positive-only growth line charts at zero without negative ticks and separates xLabel from ticks', () => {
  const block: KbCanvasBlock = {
    kind: 'canvas',
    title: null,
    components: [
      { id: 'root', component: 'Column', children: ['ch'] },
      {
        id: 'ch',
        component: 'Chart',
        variant: 'line',
        xLabel: 'Годы',
        labels: ['0', '10', '20'],
        series: [{ name: 'Balance', values: [100_000, 500_000, 2_338_000] }],
      },
    ],
  }
  const { container } = render(<ReadyCanvas block={block} />)
  const yTicks = [...container.querySelectorAll('.cv-ln svg > g > text')].map(el => el.textContent ?? '')
  expect(yTicks.some(t => t.startsWith('-'))).toBe(false)
  expect(yTicks[0]).toBe('0')
  const xLabel = container.querySelector<SVGTextElement>('.cv-ln .cv-xlbl')
  const xTick = [...container.querySelectorAll<SVGTextElement>('.cv-ln svg g[data-current] text, .cv-ln svg > g text')].find(el => el.textContent === '10')
  expect(xLabel).not.toBeNull()
  expect(xTick).toBeDefined()
  expect(Number(xLabel?.getAttribute('y')) - Number(xTick?.getAttribute('y'))).toBeGreaterThanOrEqual(20)
})

it('formats raw floating-point @call calc results in Stat cleanly', () => {
  const block: KbCanvasBlock = {
    kind: 'canvas',
    title: null,
    data_model: { p: 100_000, r: 0.08, n: 10 },
    components: [
      { id: 'root', component: 'Column', children: ['st'] },
      {
        id: 'st',
        component: 'Stat',
        label: 'Future value',
        value: { '@call': 'calc', args: { expr: 'p * (1 + r)^n' } },
      },
    ],
  }
  const { container } = render(<ReadyCanvas block={block} />)
  const text = container.querySelector('.cv-stat strong')?.textContent ?? ''
  expect(text).not.toContain('215892.4997')
  expect(text).not.toMatch(/\.\d{5,}/u)
  expect(text).toMatch(/215[.,\s\u00a0\u202f]?892/u)
})

it('promotes a sole alternate root container in Draft, flips peak tooltips below, draws bar zero lines, and halos line labels', async () => {
  const draft = new Draft()
  const source: KbCanvasBlock['components'] = [
    { id: 'root2', component: 'Column', children: ['bar', 'ln', 'sc'] },
    { id: 'bar', component: 'Chart', variant: 'bar', labels: ['A', 'B'], series: [{ name: 'Delta', values: [-20, 40] }] },
    { id: 'ln', component: 'Chart', variant: 'line', labels: ['1', '2'], series: [{ name: 'Peak', values: [100, 10] }] },
    {
      id: 'sc',
      component: 'Scene',
      width: 300,
      height: 120,
      elements: [{ shape: 'line', x1: 20, y1: 60, x2: 280, y2: 60, arrow: 'end', label: 'Потеря' }],
    },
  ]
  draft.add(source)
  expect(draft.tree()[0]?.id).toBe('root')
  const { container } = render(<ReadyCanvas block={{ kind: 'canvas', title: null, components: source }} />)
  expect(container.querySelectorAll('.cv-bar-zero')).toHaveLength(2)
  expect(container.querySelector('.cv-scene-line-lbl')?.textContent).toBe('Потеря')
  const slider = screen.getByRole('slider', { name: 'Peak' })
  await act(async () => { fireEvent.focus(slider) })
  expect(container.querySelector('.cv-tip')?.classList.contains('cv-tip--below')).toBe(true)
})

it('moves a Card wrapping controls into the bottom .cv-deck below Scene and renders Toggle as a label', () => {
  const block: KbCanvasBlock = {
    kind: 'canvas',
    title: null,
    data_model: { on: true },
    components: [
      { id: 'root', component: 'Column', children: ['cardCtl', 'sc'] },
      { id: 'cardCtl', component: 'Card', title: 'Controls', child: 'tg' },
      { id: 'tg', component: 'Toggle', label: 'Active', value: { '@path': '/on' } },
      { id: 'sc', component: 'Scene', width: 200, height: 100, elements: [{ shape: 'circle', cx: 100, cy: 50, r: 20 }] },
    ],
  }
  const { container } = render(<ReadyCanvas block={block} />)
  const scene = container.querySelector('.cv-scene')!
  const deck = container.querySelector('.cv-deck')!
  expect(scene.compareDocumentPosition(deck) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  expect(container.querySelector('label.cv-toggle')).not.toBeNull()
})

it('recovers valid components from a multi-component line with a mid-line brace miscount', () => {
  const badLine =
    '{"updateComponents":{"components":[' +
    '{"id":"s1","component":"Stat","label":"Сложный","value":{"@call":"format","args":' +
    '{"template":"{v:.0f} ₽","v":{"@call":"calc","args":{"expr":"P * (1 + r/100)^25"}}}}}},' +
    '{"id":"s2","component":"Stat","label":"Простой","value":{"@call":"format","args":' +
    '{"template":"{v:.0f} ₽","v":{"@call":"calc","args":{"expr":"P * (1 + r*25/100)"}}}}}]}}'
  const { values } = readValues(badLine + '\n')
  const comps = componentsOf(values)
  expect(comps).toHaveLength(2)
  expect(comps).toMatchObject([{ id: 's1' }, { id: 's2' }])
})

const wrapper = ({children}:{children:ReactNode}) => <CanvasTurn chatId="chat" turnId="slider">{children}</CanvasTurn>
it('preserves user slider changes across the LiveCanvas to ReadyCanvas handoff', async () => {
  const dm = JSON.stringify({ updateDataModel: { path: '/', value: { k: 2 } } })
  const body = dm + '\n' + line(
    { id: 'root', component: 'Column', children: ['sl', 'st'] },
    { id: 'sl', component: 'Slider', label: 'Gain', value: { '@path': '/k' }, min: 1, max: 10, step: 1 },
    { id: 'st', component: 'Stat', value: { '@call': 'format', args: { template: '{k}x' } }, label: 'Factor' },
  ) + '\n'
  const live = render(<LiveCanvas body={body} closed={false} />, {wrapper})
  const slider = live.container.querySelector<HTMLInputElement>('input[type="range"]')
  expect(slider).not.toBeNull()
  await act(async () => {
    if (slider) {fireEvent.change(slider, { target: { value: '8' } })}
  })
  expect(live.container.querySelector('.cv-stat strong')?.textContent).toBe('8x')
  live.unmount()

  const readyBlock: KbCanvasBlock = {
    kind: 'canvas',
    title: null,
    data_model: { k: 2 },
    components: [
      { id: 'root', component: 'Column', children: ['sl', 'st'] },
      { id: 'sl', component: 'Slider', label: 'Gain', value: { '@path': '/k' }, min: 1, max: 10, step: 1 },
      { id: 'st', component: 'Stat', value: { '@call': 'format', args: { template: '{k}x' } }, label: 'Factor' },
    ],
  }
  const ready = render(<ReadyCanvas block={readyBlock} />, {wrapper})
  expect(ready.container.querySelector('.cv-stat strong')?.textContent).toBe('8x')
})

it('renders clean nice-step X-axis ticks on formula line plots instead of arbitrary sample indices', () => {
  const plotBlock: KbCanvasBlock = {
    kind: 'canvas',
    title: null,
    data_model: { P: 100_000, r: 8 },
    components: [
      { id: 'root', component: 'Column', children: ['ch'] },
      {
        id: 'ch',
        component: 'Chart',
        variant: 'line',
        xRange: [0, 25],
        xLabel: 'Годы',
        series: [{ name: 'Compound', expr: 'P * (1 + r/100)^x' }],
      },
    ],
  }
  const { container } = render(<ReadyCanvas block={plotBlock} />)
  const xTickTexts = [...container.querySelectorAll('.cv-ln svg > text:not(.cv-xlbl)')].map(el => el.textContent)
  expect(xTickTexts).toEqual(['0', '5', '10', '15', '20', '25'])
})
