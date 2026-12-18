import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ReactNode } from 'react'
import type { BbChatMessage, BbChatSnapshot, KbMessagePart } from '../types'
import { LiveText } from './stream'
import { PendingTurn, TurnView } from './turn'
import Rich from '../shared/rich'

// The app loads the renderer before the first answer. Tests take it directly.
vi.mock('../shared/markdown', async load => ({ ...await load<{prepareMarkdown: () => void}>(),
  Formatted: (props: { text: string; marks?: ReadonlyArray<ReactNode> }) => <Rich {...props} inline={false} /> }))
vi.mock('../core', () => ({ Icon: ({ name, className }: { name: string; className?: string }) => <svg data-icon={name} className={className} />, mark: vi.fn(), go: vi.fn() }))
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

it('keeps the previous plan inside its own work disclosure even when there were no tool rows', () => {
  const answer = message([text])
  answer.state = 'done'
  answer.bbAssistant = { turnId: 'older', fragments: [], plan: {
    agent: 'codex', sourceSeq: 2, updated_at: 123, turnId: 'older', ended: true,
    steps: [{ text: 'Read', status: 'completed' }, { text: 'Compare', status: 'failed' },
      { text: 'Summarize', status: 'in_progress' }],
  } }
  const { container } = render(<TurnView index={0} last={false} chatId="chat" engine="codex" writable
    turn={{ id: 'old', answers: [answer] }} />)
  expect(screen.queryByText('Compare')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: /Work/ }))
  const fold = container.querySelector('.th__fold')
  expect(fold?.textContent).toContain('ended · 1 of 3 done')
  expect(fold?.textContent).toContain('failed')
  expect([...container.querySelectorAll('.th__fold .pl53-t')].map(row => row.textContent)).toEqual(['Read', 'Compare', 'Summarize'])
  expect(fold?.querySelector('button, [data-st=run], [data-st=wait]')).toBeNull()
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

it('opens the exact Explore search under its original answer, even after a follow-up', async () => {
  const {go} = await import('../core')
  render(<TurnView index={0} last={false} chatId="chat" engine="codex" writable
    papers={[{id:'run-1',found:8}]} turn={{id:'t', answers:[message([text])]}} />)
  expect(screen.getByText('8 papers found for this chat').closest('.x-note')).toBeTruthy()
  fireEvent.click(screen.getByRole('button',{name:'Open in Explore'}))
  expect(go).toHaveBeenCalledWith('explore',{tab:'chat',run:'run-1'})
})

it.each([true, false])('shows a pending send until a real turn starts (sending %s)', sending => {
  const pending = { text: 'Next question', agent: 'Codex', begin: 0, started: Date.now(), sending }
  const {container} = render(<PendingTurn pending={pending} onStop={vi.fn()} />)
  tick(110_000)
  expect(container.querySelector('.th__label')?.textContent).toBe('Waiting to send')
})

it('says the agent is starting while the private service is not ready', async () => {
  vi.stubGlobal('skazPaper', { bbPhase: async () => 'waiting' })
  const pending = { text: 'Next question', agent: 'Codex', begin: 0, started: Date.now(), sending: true }
  const {container} = render(<PendingTurn pending={pending} onStop={vi.fn()} />)
  await act(async () => { vi.advanceTimersByTime(1000) })
  expect(container.querySelector('.th__label')?.textContent).toBe('Starting Codex')
  vi.unstubAllGlobals()
})

it('keeps the waiting label during the gap between a saved question and its turn', () => {
  const {container} = render(<TurnView index={0} chatId="chat" engine="codex" last writable
    turn={{id:'handoff', answers:[]}} live={new LiveText()} />)
  tick(110_000)
  expect(container.querySelector('.th__label')?.textContent).toBe('Waiting to send')
})

it('shows the browser refusal in web search history', () => {
  const detail = 'Your VPN hides the address of this site. SKAZ can’t check that it is public.'
  render(<TurnView index={0} last chatId="chat" engine="codex" writable
    turn={{id:'turn',answers:[]}} decisions={{native:[], resolved:[], product:[{
      id:'search', kind:'web_search', status:'allowed', effect:'failed', title:'Search the web',
      detail, decisions:[], undoable:false,
    }]}} />)
  fireEvent.click(screen.getByRole('button', {name:/Work/}))
  expect(screen.getByText(detail)).toBeTruthy()
})

const ask = (id: string, content: string): BbChatMessage => ({ ...message([{ type:'text', text:content }]), id, role:'user', state:'done' })

it.each([
  ['short question', 'Why does spacing help?', undefined],
  ['long question', 'x'.repeat(150), 'long'],
  ['very long question', 'x'.repeat(300), 'xl'],
])('marks only the first %s as the chat heading', (_name, content, size) => {
  const turn = (id: string, first: boolean) => <TurnView key={id} index={first ? 0 : 1} first={first} last={false} chatId="chat" engine="codex"
    writable turn={{ id, question:ask(id, content), answers:[message([text])] }}/>
  const {container} = render(<>{turn('a', true)}{turn('b', false)}</>)
  const [first, second] = container.querySelectorAll('.msg--user')
  expect(first?.getAttribute('data-first')).toBe('true')
  expect(first?.getAttribute('data-long') ?? undefined).toBe(size)
  expect(second?.hasAttribute('data-first')).toBe(false)
  expect(second?.hasAttribute('data-long')).toBe(false)
})

it('collapses bare reasoning spam, uses semantic icons (including tool-search) without clock dial and reports Drawing visual canvas during live canvas streaming', () => {
  const thought = (id: string) => ({ type: 'tool', name: 'reasoning', label: 'Thought', call_id: id, status: 'unknown' }) as const
  const select = { type: 'tool', name: 'tool-search', label: 'Selected tools', call_id: 's1', status: 'done' } as const
  const doneCanvas = { type: 'tool', name: 'skaz_answer_blocks', label: 'Prepared visual layout', call_id: 'b1', status: 'done' } as const
  const bus = new LiveText()
  const ans = message([thought('r1'), select, doneCanvas, thought('r2')])
  const { container, rerender } = render(<TurnView index={0} last chatId="chat" engine="codex" writable
    turn={{ id: 't', answers: [ans] }} live={bus} />)
  expect(container.querySelector('.w54-dial')).toBeNull()
  expect(container.querySelector('.g-work')).not.toBeNull()
  expect(container.querySelectorAll('.call')).toHaveLength(2)
  expect([...container.querySelectorAll('.call__ic svg')].map(el => el.getAttribute('data-icon'))).toEqual(['sparkles', 'layout-grid'])
  act(() => {
    bus.push({ turnId: 'one', items: [{ fragmentId: 'f', firstSeq: 1, lastSeq: 2, createdAt: 1, text: 'Intro\n```skaz-canvas\n{"updateComponents":{"components":[{"id":"root"' }] })
    rerender(<TurnView index={0} last chatId="chat" engine="codex" writable
      turn={{ id: 't', answers: [ans] }} live={bus} />)
  })
  tick(2100)
  expect(container.querySelector('.th__label')?.textContent).toBe('Drawing visual canvas')
})
