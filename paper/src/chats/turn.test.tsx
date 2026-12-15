import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ReactNode } from 'react'
import type { BbChatMessage, BbChatSnapshot, KbMessagePart } from '../types'
import { LiveText } from './stream'
import { TurnView } from './turn'

vi.mock('../core', () => ({ Icon: () => null, mark: vi.fn() }))
vi.mock('./SaveAnswer', () => ({ AnswerFooter: () => null }))
vi.mock('../composer/references', () => ({ tokenLabel: vi.fn() }))
vi.mock('./decisions', () => ({ Requests: () => null }))
vi.mock('./question', () => ({ ClosedQuestion: () => null }))
vi.mock('./dialogs', () => ({ linkTo: vi.fn() }))
vi.mock('./answer', () => ({
  Answer: () => null, WebLinks: () => null, AnswerSources: ({ children }: {children: ReactNode}) => <>{children}</>,
}))

const start = '2026-01-01T00:00:00.000Z'
function message(parts: Array<KbMessagePart>): BbChatMessage {
  return {
    id:'answer', role:'assistant', seq:1, engine:'codex', created_at:start, model:null, state:'streaming',
    parts, failure:null, saved_page_id:null, input:null,
  }
}
const text = { type:'text', text:'First observations.' } as const
function search(call_id: string, note: string) {
  return { type:'tool', name:'skaz_search', label:'Searching the library', note, status:'running', call_id } as const
}
function setup(initial: BbChatMessage, active = true) {
  const onStop = vi.fn()
  const retry = vi.fn()
  const bus = new LiveText()
  const props = { index:0, last:true, chatId:'chat', engine:'codex' as const, writable:true,
    live:active ? bus : undefined, onStop, retry }
  const turn = (answer: BbChatMessage, plan?: BbChatSnapshot['plan']) =>
    <TurnView {...props} turn={{ id:'turn', answers:[answer] }} plan={plan}/>
  const {container, rerender} = render(turn(initial))
  const change = (answer: BbChatMessage, plan?: BbChatSnapshot['plan']) => rerender(turn(answer,plan))
  const label = () => container.querySelector('.th__label')?.textContent
  const clock = () => container.querySelector('.th__time')?.textContent
  const caret = () => container.querySelector<HTMLElement>('.tx-caret')
  return {onStop, retry, bus, container, change, label, clock, caret}
}
const tick = (ms: number) => act(() => {vi.advanceTimersByTime(ms)})
beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date(start))
})
afterEach(() => vi.useRealTimers())

it('puts the current step and query below the words, without a cursor during five seconds of work', () => {
  const {container, change, label, clock, caret} = setup(message([text]))
  expect(caret()?.hidden).toBe(false)
  tick(1000)
  change(message([text, search('one','plant colours')]))
  tick(5000)
  const answer = container.querySelector('.tx-live')!
  expect(answer.textContent).toContain(text.text)
  expect(answer.compareDocumentPosition(container.querySelector('.th')!)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
  expect(label()).toContain('Searching the library')
  expect(label()).toContain('plant colours')
  expect(clock()).toBe('0:06')
  expect(caret()?.hidden).toBe(true)
})

it('counts silence from the last real change, ignoring replay and recovering on new prose', () => {
  const {change, label, clock, onStop, bus, caret} = setup(message([text]))
  tick(20_000)
  change(message([text, search('one','first')]))
  tick(19_000)
  change(message([text, search('two','first')]))
  tick(29_000)
  expect(label()).toContain('Searching the library')
  change(message([text, search('two','first')]))
  tick(5000)
  expect(label()).toContain('No news from Codex for')
  expect(clock()).toBe('0:34')
  fireEvent.click(screen.getByRole('button', {name:'Stop'}))
  expect(onStop).toHaveBeenCalledOnce()
  const update = {turnId:'one', items:[{fragmentId:'part', firstSeq:1, lastSeq:2, createdAt:1, text:text.text + ' More'}]}
  bus.push(update)
  tick(1000)
  expect(label()).toContain('Searching the library')
  expect(clock()).toBe('1:14')
  expect(caret()?.hidden).toBe(false)
  tick(28_000)
  bus.push(update)
  tick(2000)
  expect(label()).toContain('No news from Codex for')
  expect(caret()?.hidden).toBe(true)
})

it('keeps the 10-second slow start and the minimum step display time with plan priority', () => {
  const {label, change} = setup(message([]))
  expect(label()).toBe('Starting Codex')
  tick(10_000)
  expect(label()).toBe('Codex hasn’t answered yet')
  expect(screen.getByRole('button', {name:'Stop'})).toBeTruthy()
  change(message([search('one','first')]))
  expect(label()).toContain('first')
  change(message([search('two','next')]), {
    agent:'codex', sourceSeq:1, updated_at:123, steps:[
      {text:'Fetch',status:'completed'}, {text:'Compare the numbers',status:'in_progress'}, {text:'Save',status:'pending'},
    ],
  })
  tick(1100)
  expect(label()).toContain('first')
  tick(1000)
  expect(label()).toMatch(/^Step 2 of 3 · Compare the numbers/)
})

it('gives a failed turn one reason and a direct retry', () => {
  const answer = message([])
  answer.state = 'failed'
  answer.failure = {kind:'network',message:'Agent connection closed.',retry_at:null,code:null}
  const {retry} = setup(answer, false)
  expect(screen.getAllByRole('alert')).toHaveLength(1)
  expect(screen.getByRole('alert').textContent).toContain('Agent connection closed.')
  fireEvent.click(screen.getByRole('button',{name:'Try again'}))
  expect(retry).toHaveBeenCalledOnce()
})

it('keeps only the final failure and supports retry without an assistant message', () => {
  const answer = message([text])
  answer.state = 'failed'
  answer.failure = {kind:'network',message:'Earlier failure',retry_at:null,code:null}
  const system: BbChatMessage = { ...answer, id:'error', role:'system', parts:[],
    failure:{...answer.failure, message:'Final failure'} }
  const retry = vi.fn()
  const failed = (answers: Array<BbChatMessage>) =>
    <TurnView turn={{id:'turn', answers}} index={0} last chatId="chat" engine="codex" writable retry={retry} retryFailed />
  const { rerender } = render(failed([answer,system]))
  expect(screen.getByRole('alert').textContent).toContain('Final failure')
  expect(screen.queryByText('Earlier failure')).toBeNull()
  rerender(failed([]))
  fireEvent.click(screen.getByRole('button',{name:'Try again'}))
  expect(retry).toHaveBeenCalledOnce()
})
