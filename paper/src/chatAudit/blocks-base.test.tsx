import './env'
import { render, cleanup } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'
import type { KbAnswerBlockPart } from '../types'
import { AnswerBlock } from '../chats/blocks'
import Timeline from '../chats/blocks/timeline'
import DataTable from '../chats/blocks/data_table'
import { sortRows } from '../chats/canvas/catalog'
import { evaluateExpr } from '../chats/canvas/expr'
import { LiveCanvas } from '../chats/canvas'
import { fake } from './fakes'

afterEach(cleanup)
const update = (...components: Array<object>) => JSON.stringify({ updateComponents: { components } })

it('a broken closed canvas says why', () => {
  const error = 'Canvas dataModel has more than 64 values.'
  const part: KbAnswerBlockPart = { type: 'answer_block', id: 'b', state: 'broken', kind: 'canvas', block: null, sources: [],
    hidden: 0, error, raw: update({ id: 'root', component: 'Text', text: 'Схема' }), beside: false, link: null, markdown: null }
  const view = render(<AnswerBlock part={part} chatId="c" refs={() => null}/>)
  expect(view.container.textContent).toContain('64 values')
})

it('a canvas the server rejects for data size is rejected live too', () => {
  const data = Object.fromEntries(Array.from({ length: 30 }, (_, i) => ['k' + i, 'x'.repeat(400)]))
  const body = JSON.stringify({ updateDataModel: { path: '/', value: data } }) + '\n' + update({ id: 'root', component: 'Text', text: 't' })
  const view = render(<LiveCanvas body={body} closed/>)
  expect(view.container.textContent).toMatch(/omitted|invalid|could not/iu)
})

const event = (id: string, src: Array<number>, when: string | null = null) => ({ id, src, agent: false, when, title: id, text: null })
const cite = (start_ms: number | null, page: number | null) => ({ type: 'cite', citation: { material_id: 'mat-1', seg: 1, available: true, material_title: 'L',
  start_ms, end_ms: start_ms, page, quote: null, index: null } })
it('a recording moment on a timeline shows its time, and only an event without one has no date', () => {
  const block = { kind: 'timeline' as const, title: null, events: [event('talk', [0]), event('page', [1]), event('named', [0], '1998'), event('own', [])] }
  const view = render(<Timeline block={block} part={fake({ sources: [cite(725_000, null), cite(null, 4)] })} refs={() => null}/>)
  expect([...view.container.querySelectorAll('time')].map(node => node.textContent)).toEqual(['12:05', 'No date', '1998', 'No date'])
})

it('sorts decimal comma strings by value', () => {
  const sorted = sortRows([['1,5 мс'], ['1,25 мс']], { index: 0, ascending: true }).map(r => r.cells[0])
  expect(sorted).toEqual(['1,25 мс', '1,5 мс'])
})

it('sorts thousands written with a space by value', () => {
  const sorted = sortRows([['1 200'], ['900']], { index: 0, ascending: true }).map(r => r.cells[0])
  expect(sorted).toEqual(['900', '1 200'])
})

it('old data table does not force Russian number format on an English table', () => {
  const block = { kind: 'data_table' as const, title: null, columns: [{ label: 'Value', kind: 'number' as const }], rows: [[1234.5]], id: 't', src: [], agent: true }
  const view = render(<DataTable block={block} part={fake({ sources: [] })} refs={() => null}/>)
  expect(view.container.querySelector('td')?.textContent).toMatch(/1,?234\.5/u)
})

const best = (work: () => void) => Math.min(...Array.from({ length: 9 }, () => { const t = performance.now(); work(); return performance.now() - t }))
const run = (e: string) => () => { for (let i = 0; i < 2000; i++) {evaluateExpr(e, { x: i / 100 })} }
it('keeps evaluating quickly after many different expressions', () => {
  const expr = 'sin(x*pi)*exp(-x/10)+cos(2*x)^2 - sqrt(abs(x))/(1+x*x)'
  const early = best(run(expr))
  for (let i = 0; i < 600; i++) {evaluateExpr('x + ' + i, { x: 1 })}
  expect(best(run(expr + ' + 0'))).toBeLessThan(early * 2.5)
})

const chart = (expr: string) => JSON.stringify({ updateComponents: { components: [{ id: 'root', component: 'Column', children: ['t', 'c'] },
  { id: 't', component: 'Text', text: 'Рост' }, { id: 'c', component: 'Chart', variant: 'plot', xRange: [0, 1], series: [{ name: 'y', expr }] }] } })
it('a formula with an unknown name says so instead of drawing empty axes', () => {
  const bad = render(<LiveCanvas body={chart('k*x')} closed/>)
  expect(bad.container.textContent).toMatch(/omitted|could not|unknown/iu)
  expect(bad.container.textContent).toContain('Рост')
  cleanup()
  const good = render(<LiveCanvas body={chart('2*x + sin(pi*x)')} closed/>)
  expect(good.container.textContent).not.toMatch(/omitted|could not|unknown/iu)
})

const broken = (kind: string, raw: string): KbAnswerBlockPart => fake({ type: 'answer_block', id: 'b', state: 'broken', kind, block: null, sources: [],
  hidden: 0, error: 'rows[1] has 3 cells instead of 2.', raw, beside: false, link: null, markdown: null })
it('sends the kind and the data of a broken block to the agent, cut to a sane size', () => {
  const quotes: Array<string> = []
  const take = (event: Event) => { quotes.push(fake<CustomEvent<{ quote: string }>>(event).detail.quote); event.preventDefault() }
  window.addEventListener('paper:attach', take)
  try {
    for (const [kind, raw] of [['data_table', '{"type":"data_table","rows":[[1,2],[1,2,3]]}'], ['canvas', update({ id: 'root', component: 'Text', text: 'Схема' })],
      ['chart', '{"type":"chart","bars":"' + 'x'.repeat(19_000) + '"}']] as const) {
      const view = render(<AnswerBlock part={broken(kind, raw)} chatId="c" refs={() => null}/>)
      const button = [...view.container.querySelectorAll('button')].find(node => /ask to fix/iu.test(node.textContent ?? ''))!
      button.click()
      cleanup()
    }
  } finally { window.removeEventListener('paper:attach', take) }
  expect(quotes).toHaveLength(3)
  expect(quotes[0]).toContain('data_table')
  expect(quotes[0]).toContain('[[1,2],[1,2,3]]')
  expect(quotes[0]).toContain('rows[1] has 3 cells')
  expect(quotes[1]).toContain('Схема')
  expect(quotes[1]).toContain('rows[1] has 3 cells')
  expect(quotes[2]!.length).toBeLessThan(6000)
  expect(quotes[2]).toContain('"type":"chart"')
})
