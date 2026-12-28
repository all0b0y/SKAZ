import { fireEvent, render } from '@testing-library/react'
import { expect, it } from 'vitest'
import { LiveCanvas } from '.'
import { CanvasReader } from './document'
import { splitCanvas } from './messages'

const update = (...components: Array<object>) => JSON.stringify({ updateComponents: { components } })
const root = (...children: Array<string>) => ({ id: 'root', component: 'Column', children })
const table = (id: string, rows: Array<Array<string | number>>) => ({ id, component: 'Table', columns: ['№', 'Итого'], rows })
const schedule = table('schedule', [['1', 'A–F; B–E; C–D'], ['2', 'D–A; E–C; F–B'], ['3', 'A–E; F–D; B–C'],
  ['4', 'C–A; D–B; E–F'], ['5', 'B–A; C–F; D–E']])
const draw = update(root('schedule'), schedule)
const original = update(root('shipments', 'summary')) + '\n' +
  update(table('shipments', [['C4', 3510], ['D1', 5049]]), table('summary', [['Итого', 25_010]]))

// Real endings from OpenCode and Codex. A fence consumes the last line separator.
const cases = [
  { name: 'missing array and wrapper closers', valid: draw, broken: draw.replace(']]}]}}', ']]}}') },
  { name: 'extra brace between tables', valid: original, broken: original.replace(']]},{', ']]}},{') },
]

it('sorts recovered rows with a single SVG direction and accessible column state', () => {
  const {container} = render(<LiveCanvas body={cases[0]!.broken} closed/>)
  const column = container.querySelector('th')!
  const toggle = column.querySelector('button')!
  for (const [direction, icon, first] of [['ascending','up','1'], ['descending','down','5']]) {
    fireEvent.click(toggle)
    expect(column.getAttribute('aria-sort')).toBe(direction)
    expect(toggle.querySelector('svg.cv-sort use')?.getAttribute('href')).toBe('#i-arrow-' + icon)
    expect(toggle.textContent).toBe('№')
    expect(container.querySelector('tbody td')?.textContent).toBe(first)
  }
})

it.each(['\u0060\u0060\u0060', '~~~'])('keeps the source label adjacent to a %s fence as prose', fence => {
  const start = '⟦knowledge⟧' + fence
  const body = cases[0]!.broken
  const marked = [start + 'skaz-canvas', body, fence].join('\n')
  expect(splitCanvas('Before\n' + marked)).toEqual([
    { kind: 'text', text: 'Before\n⟦knowledge⟧' },
    { kind: 'canvas', body, closed: true },
  ])
  expect(splitCanvas(start + 'skaz-ca')).toEqual([
    { kind: 'text', text: '⟦knowledge⟧' },
    { kind: 'canvas', body: '', closed: false },
  ])
  for (const prose of ['Inline ' + marked, [fence + 'x', marked, fence + 'x', 'After'].join('\n'),
    '⟦knowledge⟧' + fence + 'json\n{}\n' + fence]) {
    expect(splitCanvas(prose)).toEqual([{ kind: 'text', text: prose }])
  }
})

it.each(cases)('loads a closed fence with $name after streaming and when reopened', ({ valid, broken }) => {
  const fence = '\u0060\u0060\u0060'
  const part = splitCanvas([fence + 'skaz-canvas', broken, fence, 'After'].join('\n'))[0]
  if (part?.kind !== 'canvas') {throw new Error('Missing fence')}
  expect(part.closed).toBe(true)
  expect(part.body).toBe(broken)
  const expected = new CanvasReader().read(valid, true)
  expect(expected.issues).toEqual([])
  expect(new CanvasReader().read(part.body, part.closed)).toEqual(expected)
  const reader = new CanvasReader()
  for (let end = 1; end <= broken.length; end++) {reader.read(broken.slice(0, end), false)}
  expect(reader.read(part.body, part.closed)).toEqual(expected)
  expect(reader.read(part.body, true)).toEqual(expected)
  expect(reader.read(broken + '\n', true)).toEqual(expected)
  expect(reader.read(valid, true)).toEqual(expected)
})

it('keeps all rows and removes the warning when closing a repaired preview', () => {
  const { broken } = cases[0]!
  const view = render(<LiveCanvas body={broken} closed={false} />)
  expect(view.getByRole('status').querySelector('.animal-loader[data-size="inline"]')).toBeTruthy()
  view.rerender(<LiveCanvas body={broken} closed />)
  expect(view.queryByRole('status')).toBeNull()
  expect(view.container.querySelector('.animal-loader')).toBeNull()
  expect(view.container.querySelectorAll('tbody tr')).toHaveLength(5)
  expect(view.container.textContent).toContain('B–A; C–F; D–E')
})

it('never commits a repair over a valid pretty-printed message in a later chunk', () => {
  const data = { updateDataModel: { path: '/values', value: { a: 1, b: 2 } } }
  const prefix = draw.slice(0, -2) + '\n'
  const reader = new CanvasReader()
  reader.read(prefix, false)
  const text = prefix + '}}\n' + JSON.stringify(data, null, 2)
  expect(reader.read(text, true)).toEqual(new CanvasReader().read(draw + '\n' + JSON.stringify(data), true))
})

it('rechecks a previously closed fence when the source grows beyond a repaired boundary', () => {
  const reader = new CanvasReader()
  const short = draw.slice(0, -2)
  const expected = new CanvasReader().read(draw, true)
  expect(reader.read(short, true)).toEqual(expected)
  expect(reader.read(draw, true)).toEqual(expected)
})

it('does not mistake a streamed array or nested data for a new JSONL message', () => {
  const nested = '{"updateDataModel":{"path":"/data","value":\n{"version":"A","items":[1,2]}}}'
  const array = '[\n' + draw + ',\n' + nested + '\n]'
  for (const text of [nested, array]) {
    const reader = new CanvasReader()
    for (let i = 1; i < text.length; i++) {
      expect(reader.read(text.slice(0, i), false).data).toEqual({})
    }
    const doc = reader.read(text, true)
    expect(doc.data).toEqual({ data: { version: 'A', items: [1, 2] } })
    expect(doc.issues).toEqual([])
    expect(doc).toEqual(new CanvasReader().read(text, true))
  }
})

it('retains data model changes before and after an unbalanced record', () => {
  const lines = [
    JSON.stringify({ createSurface: { dataModel: { note: ' } ] " { [ ', enabled: false } } }),
    cases[0]!.broken,
    '{"updateDataModel":{"path":"/enabled","value":true}}',
  ]
  const reader = new CanvasReader()
  const text = lines.join('\r\n')
  for (let i = 1; i < text.length; i++) {reader.read(text.slice(0, i), false)}
  const doc = reader.read(text, true)
  expect(doc).toEqual(new CanvasReader().read(text, true))
  expect(doc.data).toEqual({ note: ' } ] " { [ ', enabled: true })
  expect(doc.issues).toEqual([])
  expect(doc.components.map(c => c.id)).toEqual(['root', 'schedule'])
})

it('preserves valid records and reports genuine data loss in a closed canvas', () => {
  const bad = [
    '{"updateComponents":{"components":[{"id":"x","component":"Text","text":"incomplete',
    '{"updateComponents":{"components":[{"id":"x","component":"Divider"}',
    '{"updateComponents":{"components":[{"id":"x","component":"Divider"},{"id":"y","component":bad}]}}',
    '{"updateComponents":{"components":[{"id":"x","component":"Divider"}}}},{"id":"y","component":"Divider"}]}}',
  ]
  for (const line of bad) {
    const doc = new CanvasReader().read(line + '\n' + draw, true)
    expect(doc.issues, line).toContain('Invalid data')
    expect(doc.components.map(c => c.id), line).toEqual(['root', 'schedule'])
  }
})
