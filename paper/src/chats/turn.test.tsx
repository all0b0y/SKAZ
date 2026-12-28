import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ReactNode } from 'react'
import type { BbChatMessage, BbChatSnapshot, KbMessagePart } from '../types'
import { LiveText } from './stream'
import { PendingTurn, TurnView } from './turn'
import { projectChatRows } from '../../../electron/bb/chatTimeline'
import Rich from '../shared/rich'

// The app loads the renderer before the first answer. Tests take it directly.
vi.mock('../shared/markdown', async load => ({ ...await load<{prepareMarkdown: () => void}>(),
  Formatted: (props: { text: string; marks?: ReadonlyArray<ReactNode> }) => <Rich {...props} inline={false} /> }))
vi.mock('../core', () => ({ Icon: ({ name, className }: { name: string; className?: string }) => <svg data-icon={name} className={className} />, mark: vi.fn(), go: vi.fn() }))
const footer = vi.hoisted(() => vi.fn(() => null))
vi.mock('./SaveAnswer', () => ({ AnswerFooter: footer }))
vi.mock('../composer/references', () => ({ tokenLabel: vi.fn() }))
vi.mock('./question', () => ({ ClosedQuestion: () => null }))
vi.mock('./dialogs', () => ({ linkTo: vi.fn() }))
vi.mock('./answer', () => ({
  Answer: () => null, WebLinks: () => null, AnswerSources: ({ children, actions }: {children: ReactNode; actions?: ReactNode}) => <>{children}{actions}</>,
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
function setup(initial: BbChatMessage, active = true, bus = new LiveText()) {
  const onStop = vi.fn()
  const retry = vi.fn()
  const props = { index:0, last:true, chatId:'chat', engine:'codex' as const, writable:true,
    live:active ? bus : undefined, onStop, retry:initial.state === 'failed' ? retry : undefined }
  const turn = (answer: BbChatMessage, plan?: BbChatSnapshot['plan']) =>
    <TurnView {...props} turn={{ id:'turn', answers:[answer] }} plan={plan}/>
  const {container, rerender, unmount} = render(turn(initial))
  const change = (answer: BbChatMessage, plan?: BbChatSnapshot['plan']) => rerender(turn(answer,plan))
  const label = () => container.querySelector('.th__label')?.textContent
  const clock = () => container.querySelector('.th__time')?.textContent
  const caret = () => container.querySelector<HTMLElement>('.tx-caret')
  return {onStop, retry, bus, container, change, label, clock, caret, unmount}
}
const tick = (ms: number) => act(() => {vi.advanceTimersByTime(ms)})
beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date(start))
})
afterEach(() => vi.useRealTimers())

it('leaves the tournament answer free of an automatic schedule check or correction controls', () => {
  const question = {...message([]), id:'q', role:'user' as const, state:'done' as const,
    input:{text:'Составь расписание по круговой системе. Первая команда дома.',mentions:[],attachments:[],quotes:[]}}
  const answer = {...message([{type:'text',text:'| Тур | Матчи |\n|---|---|\n| 1 | A–B, C–D |\n| 2 | A–C, B–D |\n| 3 | B–C, A–D |'}]), state:'done' as const}
  const {container} = render(<TurnView turn={{id:'turn',question,answers:[answer]}} index={0} last chatId="chat"
    engine="codex" writable onStop={vi.fn()}/>)
  expect(screen.getByText(/Составь расписание/)).toBeTruthy()
  expect(container.querySelector('.schedule-check')).toBeNull()
  expect(screen.queryByText(/Пересчёт по таблице/)).toBeNull()
})

it('keeps a single animal visible through parallel tool calls and removes it on completion', () => {
  const bus = new LiveText()
  const turn = (answer:BbChatMessage) => <TurnView index={0} last chatId="chat" engine="codex" writable
    turn={{id:'turn', answers:[answer]}} live={answer.state === 'streaming' ? bus : undefined}/>
  const {container, rerender} = render(turn(message([])))
  const loader = container.querySelector('.th__sum .animal-loader[data-size="inline"]')
  expect(loader).toBeTruthy()
  const steps = [search('one','plants'),search('two','flowers')]
  rerender(turn(message(steps)))
  fireEvent.click(container.querySelector('button.th__sum')!)
  expect(container.querySelectorAll('.call[data-state="run"]')).toHaveLength(2)
  expect(container.querySelectorAll('.animal-loader')).toHaveLength(1)
  expect(container.querySelector('.spin')).toBeNull()
  rerender(turn({...message([...steps.map(step => ({...step,status:'done' as const})),text]),state:'done'}))
  expect(container.querySelector('.animal-loader')).toBeNull()
})

it('puts the current step and query above the words, without a cursor during five seconds of work', () => {
  const {container, change, label, clock, caret} = setup(message([text]))
  expect(caret()?.hidden).toBe(false)
  tick(1000)
  change(message([text, search('one','plant colours')]))
  tick(5000)
  const answer = container.querySelector('.tx-live')!
  expect(answer.textContent).toContain(text.text)
  expect(answer.compareDocumentPosition(container.querySelector('.th')!)).toBe(Node.DOCUMENT_POSITION_PRECEDING)
  expect(label()).toContain('Searching the library')
  expect(label()).toContain('plant colours')
  expect(clock()).toBe('6 s')
  expect(caret()?.hidden).toBe(true)
})

it.each(['Searching the library','Searched the library'])('UX-04 switches on the closing snapshot before a tick (%s)', labelDone => {
  const step = search('one','topic')
  const {label,change} = setup(message([step]))
  expect(label()).toContain('Searching the library')
  const done = {...step,status:'done' as const,label:labelDone}
  change(message([done,text]))
  expect(label()).toBe('Writing answer')
  change(message([done,text,search('two','next')]))
  expect(label()).toContain('next')
  change(message([done,text,{...done,call_id:'two'}]))
  expect(label()).not.toContain('Writing answer')
  expect(label()).not.toContain('Searching the library')
})

it('UX-04 ignores a recent stream fragment when a newer tool starts and resumes on the next snapshot', () => {
  const bus = new LiveText()
  bus.push({turnId:'one',items:[{fragmentId:'intro',firstSeq:1,lastSeq:3,createdAt:Date.now(),text:'Intro'}]})
  const {label,change} = setup(message([text]),true,bus)
  tick(1000)
  expect(label()).toBe('Writing answer')
  const call = search('op','current')
  const running = message([text,call])
  running.bbAssistant={turnId:'one',fragments:[{id:'intro',sourceSeqStart:1,sourceSeqEnd:3,partStart:0,partEnd:1},
    {id:'tool',callId:'op',sourceSeqStart:4,sourceSeqEnd:4,partStart:1,partEnd:2}]}
  change(running)
  expect(label()).toContain('current')
  change(message([text,{...call,status:'done'},text]))
  expect(label()).toBe('Writing answer')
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
  expect(label()).toContain('Last update')
  expect(clock()).toBe('1 min 13 s')
  fireEvent.click(screen.getByRole('button', {name:'Stop'}))
  expect(onStop).toHaveBeenCalledOnce()
  const update = {turnId:'one', items:[{fragmentId:'part', firstSeq:1, lastSeq:2, createdAt:1, text:text.text + ' More'}]}
  act(() => bus.push(update))
  tick(1000)
  expect(label()).toContain('Writing answer')
  expect(clock()).toBe('1 min 14 s')
  expect(caret()?.hidden).toBe(false)
  tick(28_000)
  bus.push(update)
  tick(2000)
  expect(label()).toContain('Last update')
  expect(caret()?.hidden).toBe(true)
})

it('CH-39 changes the empty turn at 10 s and at 30 s, then clears silence on the next step without a tick', () => {
  const {label, change} = setup(message([]))
  tick(9999)
  expect(label()).toBe('Waiting for Codex')
  tick(1)
  expect(label()).toBe('Codex hasn’t answered yet')
  tick(19_999)
  expect(label()).toBe('Codex hasn’t answered yet')
  tick(1)
  expect(label()).toBe('Last update 30 s ago')
  change(message([search('new', 'new search')]))
  expect(label()).toContain('new search')
})

it.each(['parts','fragments'])('CH-39 restores the last parallel result from %s, not the tab opening time', source => {
  const a = {...search('a','still running'),started_at:start}
  const b = {...search('b','second'),started_at:start}
  const initial = setup(message([a,b]))
  tick(29_000)
  const next = message([a, {...b,status:'done',duration_ms:source === 'parts' ? 29_000 : null}])
  if (source === 'fragments') {
    next.bbAssistant = {turnId:'one',fragments:[
      {id:'a',callId:'a',sourceSeqStart:1,sourceSeqEnd:1,partStart:0,partEnd:1,startedAt:Date.parse(start)},
      {id:'b',callId:'b',sourceSeqStart:2,sourceSeqEnd:3,partStart:1,partEnd:2,startedAt:Date.parse(start),completedAt:Date.now()},
    ]}
  }
  initial.change(next)
  tick(1000)
  expect(initial.label()).toContain('still running')
  initial.unmount()
  tick(28_000)
  const restored = setup(next)
  restored.change({...next,parts:[...next.parts]})
  tick(999)
  expect(restored.label()).toContain('still running')
  tick(1)
  expect(restored.label()).toBe('Last update 30 s ago')
  restored.unmount()
  tick(1000)
  const resumed = setup(next)
  expect(resumed.label()).toBe('Last update 31 s ago')
  act(() => resumed.bus.push({turnId:'one',items:[{fragmentId:'part',firstSeq:4,lastSeq:4,createdAt:Date.now(),text:'New prose'}]}))
  tick(32)
  expect(resumed.label()).not.toContain('Last update')
})

it('CH-39 restores slow start and the quiet threshold when switching between tabs', () => {
  tick(10_000)
  const first = setup(message([]))
  expect(first.label()).toBe('Codex hasn’t answered yet')
  first.unmount()
  tick(20_000)
  const restored = setup(message([]))
  expect(restored.label()).toBe('Last update 30 s ago')
})

it('CH-39 treats a replayed sentence as old work until a genuinely new delta arrives', () => {
  tick(65_000)
  const {bus,label} = setup(message([]))
  const update = {turnId:'one',lastTextAt:Date.now() - 35_000,
    items:[{fragmentId:'p',firstSeq:1,lastSeq:2,createdAt:Date.now() - 41_000,text:'Old sentence'}]}
  act(() => bus.push(update))
  expect(label()).toBe('Last update 35 s ago')
  tick(1000)
  expect(label()).toBe('Last update 36 s ago')
  act(() => bus.push({...update,lastTextAt:Date.now()}))
  expect(label()).toBe('Last update 36 s ago')
  act(() => bus.push({...update,lastTextAt:Date.now(),items:[{...update.items[0]!,lastSeq:3,text:'Old sentence. New sentence.'}]}))
  expect(label()).not.toContain('Last update')
})

it('CH-39 listens only while waiting, ignores a different turn and releases the listener on unmount', () => {
  const bus = new LiveText()
  const subscribe = bus.onText
  let active = 0
  const notified = vi.fn()
  const listen = vi.spyOn(bus,'onText').mockImplementation(fn => {
    ++active
    const remove = subscribe((id,at) => {notified(id); fn(id,at)})
    return () => {--active; remove()}
  })
  const answer = message([])
  answer.bbAssistant = {turnId:'one',fragments:[]}
  const {label,unmount} = setup(answer,true,bus)
  const push = (turnId: string, seq: number) => act(() => bus.push({turnId,
    items:[{fragmentId:'p',firstSeq:1,lastSeq:seq,createdAt:Date.now(),text:'Changed line '+seq}]}))
  tick(30_000)
  expect(active).toBe(1)
  push('other',1)
  expect(label()).toContain('Last update')
  push('one',1)
  expect(active).toBe(0)
  expect(label()).not.toContain('Last update')
  for (let i = 2; i < 100; ++i) {push('one',i)}
  expect(notified).toHaveBeenCalledTimes(2)
  expect(listen).toHaveBeenCalledOnce()
  tick(30_000)
  expect(active).toBe(1)
  unmount()
  expect(active).toBe(0)
  push('one',100)
  expect(notified).toHaveBeenCalledTimes(2)
})

it('keeps the 10-second slow start and updates the active plan immediately', () => {
  const {label, change} = setup(message([]))
  expect(label()).toBe('Waiting for Codex')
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
  expect(label()).toContain('Compare the numbers')
  tick(1000)
  expect(label()).toMatch(/^Step 2 of 3 · Compare the numbers/)
})

it('shows one stop before the first word, including when the turn is reopened', () => {
  const {change, container} = setup({...message([]),state:'cancelled'}, false)
  const check = () => {
    expect(container.textContent?.match(/Stopped/gu)).toHaveLength(1)
    expect(container.textContent).not.toMatch(/partial|incomplete/iu)
  }
  check()
  change({...message([search('a','')]), state:'interrupted'})
  check()
  change({...message([]), state:'interrupted', bbAssistant:{turnId:'a',withheld:true,fragments:[]}})
  check()
  expect(screen.queryByRole('button',{name:'Retry delivery'})).toBeNull()
})

it.each(['en','ru'])('explains a hidden answer without a clock, retry or footer in %s', lang => {
  const previous = document.documentElement.lang
  document.documentElement.lang = lang
  footer.mockClear()
  try {
    const answer:BbChatMessage = {...message([]),state:'interrupted',work_duration_ms:4000,
      bbAssistant:{turnId:'a',withheld:true,withheldReason:'sources',fragments:[]}}
    const {container} = render(<TurnView turn={{id:'turn',answers:[answer]}} index={0} last chatId="chat"
      engine="codex" writable retry={vi.fn()} retryFailed />)
    expect(screen.getByRole('status').textContent).toBe(lang === 'ru'
      ? 'Ответ скрыт. Изменился доступ или недоступны исходные данные.'
      : 'Answer hidden. Access changed or the source data is unavailable.')
    expect(container.textContent).not.toMatch(/Stopped|Останов|4 s|4 с|Retry|Copy/iu)
    expect(screen.queryByRole('button')).toBeNull()
    expect(footer).not.toHaveBeenCalled()
  } finally {document.documentElement.lang = previous}
})

it('explains an incomplete reply only when the stopped turn contains an answer', () => {
  const {container} = setup({...message([text]),state:'cancelled'}, false)
  expect(container.textContent?.match(/Stopped/gu)).toHaveLength(1)
  expect(container.textContent).toContain('This answer is incomplete.')
})

it('gives a failed turn one reason and a direct retry', () => {
  const answer = message([])
  answer.state = 'failed'
  answer.failure = {kind:'network',message:'Agent connection closed.',retry_at:null,code:null}
  const {retry} = setup(answer, false)
  expect(screen.getAllByRole('alert')).toHaveLength(1)
  expect(screen.getByRole('alert').textContent).toContain('Agent connection closed.')
  fireEvent.click(screen.getByRole('button',{name:'Retry delivery'}))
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

it.each([
  ['deny', 'read', 'i2', 'bb-turn:a', 1, 0],
  ['deny', 'read', 'i3', 'bb-turn:a', 2, 1],
  ['deny', 'read', null, 'bb-turn:a', 2, 1],
  ['allow_once', 'read', 'i2', 'bb-turn:a', 2, 1],
  ['allow_chat', 'list', 'i2', 'bb-turn:a', 2, 1],
  ['deny', 'list', 'i2', 'bb-turn:a', 2, 1],
  ['deny', 'read', 'i2', 'bb-turn:other', 1, 1],
] as const)('projects %s for %s (%s in %s) without inferring a denial from a failed read',
  async (decision,detail,itemId,messageId,rowCount,failures) => {
    const answers=await projectChatRows([{
      sourceSeqStart:15,sourceSeqEnd:19,createdAt:1000,turnId:'a',id:'row-1',kind:'work',
      workKind:'file-read',callId:'i2',status:'failed',durationMs:16_000,
    }],{engine:'opencode',model:null,live:false,resolveSources:async()=>[]})
    const part = {kind:'approval' as const,id:'r1',subject:'tool_use' as const,detail,itemId,messageId,
      note:'SKILL.md',reason:null,decisions:[]}
    const {container}=render(<TurnView index={0} last={false} chatId="chat" engine="opencode" writable
      turn={{id:'turn',answers}} decisions={{native:[],product:[],resolved:[{decision,part}]}}/>)
    fireEvent.click(container.querySelector<HTMLButtonElement>('.th__sum')!)
    expect(container.querySelectorAll('.calls .call')).toHaveLength(rowCount)
    expect(container.querySelectorAll('.call[data-state="error"]')).toHaveLength(failures)
    expect(container.querySelector('.th__err')?.textContent).toBe(failures?'1 failed':undefined)
    expect(container.textContent).not.toContain('tool_use')
    if (decision === 'allow_chat') {expect(container.textContent).toContain('Allowed in this chat')}
    if(!failures){
      expect(container.querySelector('.call[data-state="denied"]')?.textContent).toContain('SKILL.md')
      expect(container.textContent).toContain('Denied')
      expect(container.textContent).toContain('16 s')
    }
  })

it.each([['en','Request to a connected app','Denied by you'],['ru','Запрос к подключённому приложению','Вы отклонили запрос']])(
  'distinguishes a native MCP refusal, a separate failure and a product denial (%s)', (lang,request,refusal) => {
    const previous = document.documentElement.lang
    document.documentElement.lang = lang
    try {
      const tool = {type:'tool',name:'skaz_mcp_call',label:'Request to a connected app',duration_ms:13_000} as const
      const denied = {...tool,status:'stopped',call_id:'a',denied:true,deniedByUser:true} as const
      const answer = message([denied,{...tool,call_id:'b',status:'error',duration_ms:750},{...tool,call_id:'c',status:'done'}])
      answer.state='done'
      const {container}=render(<TurnView index={0} last chatId="chat" engine="codex" writable
        turn={{id:'turn',answers:[answer]}} decisions={{native:[],resolved:[],product:[{
          kind:'mcp_call',id:'permission',title:'PRIVATE',detail:'PRIVATE',status:'denied',decisions:[],effect:null,undoable:false,
          mcp:{connectionId:'ext',name:'Calendar',operation:'list',scope:'denied',recipient:'PRIVATE'},
        }]}}/>)
      fireEvent.click(container.querySelector<HTMLButtonElement>('.th__sum')!)
      const calls=container.querySelectorAll('.calls .call')
      expect([...calls].map(row=>row.getAttribute('data-state'))).toEqual(['denied','error','ok','denied'])
      expect(calls[0]?.textContent).toContain(refusal)
      expect(calls[1]?.textContent).toContain('<1')
      expect(calls[2]?.textContent).toBe(request)
      expect(calls[3]?.textContent).toContain('Calendar · list')
      expect(container.textContent).not.toMatch(/PRIVATE|13 s|13 с|Contacted/)
    } finally {document.documentElement.lang = previous}
  })

it('keeps verified MCP recipient names and localizes grouped activity without raw execute names', () => {
  const previous = document.documentElement.lang
  document.documentElement.lang = 'ru'
  try {
    const answer = message([{type:'tool',name:'tool-search',call_id:'grp1',
      label:'Selected tools ×2, updating memory',status:'error',duration_ms:821}])
    answer.state = 'done'
    const {container}=render(<TurnView index={0} last chatId="chat" engine="opencode" writable
      turn={{id:'turn',answers:[answer]}} decisions={{native:[],resolved:[],product:[{
        kind:'mcp_call',id:'receipt',title:'PRIVATE',detail:'PRIVATE',status:'allowed',decisions:[],effect:'applied',undoable:false,
        mcp:{connectionId:'ext',name:'Календарь',operation:'Свободные окна',scope:'once',recipient:'https://example.test'},
      }]}}/>)
    fireEvent.click(container.querySelector<HTMLButtonElement>('.th__sum')!)
    expect(container.textContent).toContain('Выбор инструментов ×2, обновляю память')
    expect(container.textContent).toContain('Календарь · Свободные окна')
    expect(container.textContent).toContain('Ошибка')
    expect(container.textContent).toContain('<1 с')
    expect(container.textContent).not.toMatch(/PRIVATE|updating memory|Selected tools/)
  } finally {
    document.documentElement.lang = previous
  }
})

it('leaves a failed read in another answer with the same item ID visible beside a denied read', async () => {
  const answers=await projectChatRows(['earlier','current'].map((turnId,i)=>({
    sourceSeqStart:i+1,createdAt:1000+i,turnId,id:'row-'+turnId,kind:'work',
    workKind:'file-read',callId:'reused',status:'failed',durationMs:(i+1)*1000,
  })),{engine:'opencode',model:null,live:false,resolveSources:async()=>[]})
  const part = {kind:'approval' as const,id:'r1',subject:'tool_use' as const,detail:'read',
    itemId:'reused',messageId:'bb-turn:current',note:'SKILL.md',reason:null,decisions:[]}
  const {container}=render(<TurnView index={0} last={false} chatId="chat" engine="opencode" writable
    turn={{id:'turn',answers}} decisions={{native:[],product:[],resolved:[{decision:'deny',part}]}}/>)
  fireEvent.click(container.querySelector<HTMLButtonElement>('.th__sum')!)
  expect(container.querySelectorAll('.calls .call')).toHaveLength(2)
  expect(container.querySelector('.call[data-state="error"]')?.textContent).toContain('1 s')
  expect(container.querySelector('.call[data-state="denied"]')?.textContent).toContain('2 s')
  expect(container.querySelector('.th__err')?.textContent).toBe('1 failed')
})

it.each([
  ['completed',36_850,37_000,'<1 s'],
  ['failed',36_850,37_000,'<1 s'],
  ['completed',undefined,37_000,''],
  ['completed',36_850,undefined,''],
] as const)('CH-09 orders confirmed reads before later calls and excludes permission wait (%s, %s, %s)',
  async (status,resolvedAt,completedAt,duration) => {
    const row = {kind:'work',turnId:'test',status:'completed',createdAt:1000}
    const answers = await projectChatRows([
      {...row,sourceSeqStart:14,sourceSeqEnd:14,id:'raw',workKind:'tool',status:'pending',callId:'read-a',toolName:'read'},
      {...row,sourceSeqStart:15,sourceSeqEnd:19,id:'file',workKind:'file-read',callId:'read-a',
        status,startedAt:1000,completedAt,durationMs:36_000},
      {...row,sourceSeqStart:23,sourceSeqEnd:24,id:'next',workKind:'command',callId:'other',createdAt:38_000,durationMs:2200},
    ],{engine:'opencode',model:null,live:false,resolveSources:async()=>[]})
    const part={kind:'approval' as const,subject:'tool_use' as const,id:'grant',itemId:'read-a',messageId:'bb-turn:test',
      detail:'read',note:'SKILL.md',reason:null,decisions:[],resolvedAt,resolvedSeq:18}
    const {container}=render(<TurnView index={0} last={false} chatId="chat" engine="opencode" writable
      turn={{id:'turn',answers}} decisions={{native:[],product:[],resolved:[{decision:'allow_once',part}]}}/>)
    fireEvent.click(container.querySelector<HTMLButtonElement>('.th__sum')!)
    const calls=container.querySelectorAll<HTMLElement>('.calls .call')
    expect(calls).toHaveLength(3)
    expect(calls[0]?.textContent).toContain('Read skill instructions')
    expect(calls[0]?.textContent).toContain('Allowed once')
    expect(calls[1]?.dataset.state).toBe(status==='completed'?'ok':'error')
    expect(calls[1]?.querySelector('.call__t')?.textContent).toBe(duration)
    expect(calls[2]?.textContent).toContain('Ran a command')
    expect(calls[2]?.textContent).toContain('2 s')
    expect(container.querySelector('.calls')?.textContent).not.toContain('36 s')
  })

it('CH-09 does not extend a permission to another read or count its wait in a command', async () => {
  const row={kind:'work',turnId:'test',status:'completed',createdAt:1000,startedAt:1000}
  const answers=await projectChatRows([
    {...row,id:'one',workKind:'file-read',callId:'read',sourceSeqStart:3,sourceSeqEnd:9,completedAt:37_000},
    {...row,id:'two',workKind:'file-read',callId:'read-2',sourceSeqStart:10,sourceSeqEnd:11,
      startedAt:38_000,completedAt:40_000},
    {...row,id:'cmd',workKind:'command',callId:'run',sourceSeqStart:12,sourceSeqEnd:18,
      startedAt:41_000,completedAt:65_000,durationMs:300},
  ],{engine:'opencode',model:null,live:false,resolveSources:async()=>[]})
  const part={kind:'approval' as const,messageId:'bb-turn:test',reason:null,decisions:[]}
  const {container}=render(<TurnView index={0} last={false} chatId="chat" engine="opencode" writable
    turn={{id:'turn',answers}} decisions={{native:[],product:[],resolved:[
      {decision:'allow_once',part:{...part,id:'c',subject:'command',detail:null,itemId:'run',resolvedAt:60_000,resolvedSeq:16}},
      {decision:'allow_once',part:{...part,id:'r',subject:'tool_use',detail:'read',itemId:'read',resolvedAt:36_500,resolvedSeq:8}},
    ]}}/>)
  fireEvent.click(container.querySelector<HTMLButtonElement>('.th__sum')!)
  const calls=container.querySelectorAll('.calls .call')
  expect(calls).toHaveLength(5)
  expect(calls[0]?.textContent).toContain('Allowed once')
  expect(calls[1]?.querySelector('.call__t')?.textContent).toBe('<1 s')
  expect(calls[2]?.querySelector('.call__t')?.textContent).toBe('2 s')
  expect(calls[3]?.textContent).toContain('Allowed once')
  expect(calls[4]?.querySelector('.call__t')?.textContent).toBe('<1 s')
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
  fireEvent.click(screen.getByRole('button',{name:'Retry delivery'}))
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

it('leaves just the dock stop button when a new chat starts', () => {
  const pending = { text:'New question',agent:'Codex',begin:0,started:Date.now() }
  const {container}=render(<><PendingTurn pending={pending}/><button type="button">Stop</button></>)
  expect(container.querySelector('.work-stop')).toBeNull()
  expect(screen.getAllByRole('button',{name:'Stop'})).toHaveLength(1)
})

it.each([true, false])('shows a pending send until a real turn starts (sending %s)', async sending => {
  const pending = { text: 'Next question', agent: 'Codex', begin: 0, started: Date.now(), sending }
  const {container} = render(<PendingTurn pending={pending} onStop={vi.fn()} />)
  await act(async () => {await vi.advanceTimersByTimeAsync(110_000)})
  expect(container.querySelector('.th__label')?.textContent).toContain(sending ? 'Waiting to send' : 'Last update')
  expect(container.querySelector('.th__time')?.textContent).toBe('1 min 50 s')
})

it('says the agent is starting while the private service is not ready', async () => {
  vi.stubGlobal('skazPaper', { bbPhase: async () => 'waiting' })
  const pending = { text: 'Next question', agent: 'Codex', begin: 0, started: Date.now(), sending: true }
  const {container} = render(<PendingTurn pending={pending} onStop={vi.fn()} />)
  await act(async () => { vi.advanceTimersByTime(1000) })
  expect(container.querySelector('.th__label')?.textContent).toBe('Starting Codex')
  vi.unstubAllGlobals()
})

it('distinguishes a sent question from the transport and keeps total elapsed time', () => {
  const {container} = render(<TurnView index={0} chatId="chat" engine="codex" last writable
    turn={{id:'handoff', answers:[]}} live={new LiveText()} />)
  tick(110_000)
  expect(container.querySelector('.th__label')?.textContent).toContain('Last update')
  expect(container.querySelector('.th__time')?.textContent).toBe('1 min 50 s')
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

it('places three web decisions before their respective searches and the final page read in native order',async()=>{
  // Isolated BB trace. Only native sequence numbers and epoch milliseconds
  // are retained. Names, identities and the repeated query are synthetic.
  const calls=[
    [22,31,1_797_795_716_887,1_797_795_843_047,1_797_795_854_715],
    [37,41,1_797_795_857_222,1_797_795_869_065,1_797_795_870_637],
    [47,51,1_797_795_872_439,1_797_795_880_750,1_797_795_882_473],
    [57,58,1_797_795_885_181,null,1_797_795_885_872],
  ] as const
  const answers=await projectChatRows(calls.map(([sourceSeqStart,sourceSeqEnd,startedAt,decision,completedAt],i)=>({
    sourceSeqStart,sourceSeqEnd,startedAt,completedAt,createdAt:startedAt,turnId:'turn',id:'row-'+i,
    kind:'work',workKind:'tool',toolName:decision?'skaz_web_search':'skaz_web_read',callId:'call-'+i,
    status:'completed',toolArgs:{query:'same'},
  })),{engine:'codex',model:null,live:false,resolveSources:async()=>[]})
  // SKAZ lists the newest records first. Its clock has one-second precision.
  const product=calls.flatMap(([,,,eventAt],i)=>eventAt?[{
    kind:'web_search' as const, status:'allowed' as const, title:'Grant '+(i+1),id:'record-'+i,detail:null,
    effect:'applied' as const, decisions:[],undoable:false,
    webSearch:{engine:'codex' as const,query:'same',requestedAt:Math.floor(eventAt/1000)*1000},
  }]:[]).reverse()
  const {container}=render(<TurnView index={0} last chatId="chat" engine="codex" writable
    turn={{id:'turn',answers}} decisions={{native:[],resolved:[],product}}/>)
  fireEvent.click(screen.getByRole('button',{name:/Work/}))
  expect([...container.querySelectorAll('.calls .call__lb')].map(row=>row.firstChild?.textContent)).toEqual([
    'Grant 1','Searched the web','Grant 2','Searched the web','Grant 3','Searched the web','Read a web page',
  ])
})

const thought = (id: string) => ({ type: 'tool', name: 'reasoning', label: 'Thought', call_id: id, status: 'unknown' }) as const
it('collapses bare reasoning spam, uses semantic icons (including tool-search) without clock dial and reports Drawing visual canvas during live canvas streaming', () => {

  const select = { type: 'tool', name: 'tool-search', label: 'Selected tools', call_id: 's1', status: 'done' } as const
  const doneCanvas = { type: 'tool', name: 'skaz_answer_blocks', label: 'Prepared visual layout', call_id: 'b1', status: 'done' } as const
  const bus = new LiveText()
  const ans = message([thought('r1'), select, doneCanvas, thought('r2')])
  const { container, rerender } = render(<TurnView index={0} last chatId="chat" engine="codex" writable
    turn={{ id: 't', answers: [ans] }} live={bus} />)
  expect(container.querySelector('.w54-dial')).toBeNull()
  expect(container.querySelector('.g-work')).not.toBeNull()
  expect(container.querySelectorAll('.call')).toHaveLength(0)
  fireEvent.click(container.querySelector('button.th__sum')!)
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

it('leaves cold start on the first ready sample without a session change', async () => {
  vi.stubGlobal('skazPaper', {bbPhase: vi.fn().mockResolvedValueOnce('waiting').mockResolvedValue('ready')})
  try {
    const pending = { text:'Message', agent:'Codex', begin:0, started:Date.now(), sending:true }
    const {container} = render(<PendingTurn pending={pending} onStop={vi.fn()}/>)
    expect(container.querySelector('.th__sum .animal-loader[data-size="inline"]')).toBeTruthy()
    await act(async()=>{await vi.advanceTimersByTimeAsync(850)})
    expect(container.querySelector('.th__label')?.textContent).toBe('Starting Codex')
    await act(async()=>{await vi.advanceTimersByTimeAsync(850)})
    expect(container.querySelector('.th__label')?.textContent).toBe('Waiting to send')
  } finally { vi.unstubAllGlobals() }
})

it('keeps public commentary in the work log above the next tool while live and on replay', () => {
  const answer = message([text, search('one','plants')])
  answer.bbAssistant = {turnId:'one',fragments:[
    {id:'first',phase:'commentary',sourceSeqStart:1,sourceSeqEnd:2,partStart:0,partEnd:1},
    {id:'tool',callId:'one',sourceSeqStart:3,sourceSeqEnd:3,partStart:1,partEnd:2},
  ]}
  const {container,bus} = setup(answer)
  bus.push({turnId:'one',items:[{fragmentId:'first',firstSeq:1,lastSeq:4,createdAt:1,text:text.text}]})
  tick(800)
  expect(container.querySelector('.work-comment')?.textContent).toBe(text.text)
  expect(screen.getAllByText(text.text)).toHaveLength(1)
  fireEvent.click(container.querySelector('button.th__sum')!)
  expect(screen.getByRole('button',{name:'Copy update'})).toBeTruthy()
  expect(screen.getAllByText(text.text)).toHaveLength(1)
})

it('keeps an explicit decline beside the test rather than reporting a failed or completed creation',()=>{
  for (const status of ['done','error'] as const) {
    const a = message([{type:'tool',name:'skaz_study_make_test',label:'Prepared a test',status,call_id:'test'}])
    const {container, unmount} = render(<TurnView index={0} last chatId="chat" engine="codex" writable
      turn={{id:'turn',answers:[a]}} decisions={{native:[], resolved:[], product:[{
        id:'perm',kind:'question',purpose:'study_consent',status:'answered',answer:'Отмена',decisions:[],effect:null,
        detail:null,title:'Question',questions:[],late:false,undoable:false,
      }]}}/>)
    fireEvent.click(container.querySelector('button.th__sum')!)
    expect(container.textContent).not.toMatch(/failed|Prepared a test/iu)
    expect(container.querySelector('.call[data-state="denied"]')?.textContent).toContain('Отмена')
    unmount()
  }
})

it.each([['Make the test','Approved','ok'],['Cancel','Cancelled','denied'],['Make the test like this. Easier.','Changed by you','ok']])(
  'shows the plan of a test once in the work log after «%s»',(answer,tag,state)=>{
    const a = message([{type:'tool',name:'skaz_study_plan_test',label:'Planned a test',status:'done',call_id:'plan'}])
    const {container} = render(<TurnView index={0} last chatId="chat" engine="codex" writable
      turn={{id:'turn',answers:[a]}} decisions={{native:[], resolved:[], product:[{
        id:'q-plan-1',kind:'question',purpose:'study_plan',status:'answered',answer,decisions:[],effect:null,
        plan:{title:'Entropy',about:'About',topics:['One'],count:4,types:['short'],knowledge:false},
        detail:null,title:'Entropy · 4 questions',late:false,undoable:false,
        questions:[{id:'q-plan-1',prompt:'Plan',required:true,multiSelect:false,allowFreeText:true,
          options:[{value:'0',label:'Make the test'},{value:'1',label:'Cancel'}]}],
      }]}}/>)
    fireEvent.click(container.querySelector('button.th__sum')!)
    const rows = [...container.querySelectorAll('.call')].filter(row => row.textContent?.includes('Test plan'))
    expect(rows).toHaveLength(1)
    expect(rows[0]?.textContent).toContain('Test plan · 4 questions')
    expect(rows[0]?.textContent).toContain(tag)
    expect(rows[0]?.getAttribute('data-state')).toBe(state)
    expect(container.textContent).not.toContain('Planned a test')
  })

it('groups repeated successful lookups and preserves their durations',()=>{
  const {container} = setup(message([1,2,3].map(i=>({...search(String(i),'plants'),label:'Searched library',status:'done',duration_ms:i*1000}))),false)
  fireEvent.click(container.querySelector('button.th__sum')!)
  const nested = container.querySelector('details')
  expect(nested?.querySelector('summary')?.textContent).toMatch(/Searched library.*×3/u)
  expect(nested?.textContent).toMatch(/1 s.*2 s.*3 s/u)
})

it('localizes the activity summary, counts and different terminal outcomes',()=>{
  const lang=document.documentElement.lang
  document.documentElement.lang='ru'
  try {
    const calls = ['cancelled','interrupted'].map((termination,i)=>({...search(String(i),''),status:'stopped' as const,termination}))
    const {container}=setup(message([...calls,{...search('done',''),found_materials:7,label:'Searched the library',status:'done'}]),false)
    fireEvent.click(container.querySelector('button.th__sum')!)
    expect(container.textContent).toContain('7 материалов')
    expect(container.textContent).toContain('Прервано')
    expect(container.textContent).toContain('Отменено')
    expect(container.textContent).not.toMatch(/library|stopped|materials/iu)
  } finally {document.documentElement.lang=lang}
})

it('reports the authorized first pass in order before provider steps without internal metadata',()=>{
  const evidence={matched:4, read:2, partial:false, failed:false, verified:true}
  const reply={...message([{...search('one',''),status:'done' as const,label:'Searched the library',found_materials:1}]),
    state:'done' as const, bbAssistant:{turnId:'turn',fragments:[],bbLocalEvidence:evidence}}
  const {container,change}=setup(reply,false)
  fireEvent.click(container.querySelector('button.th__sum')!)
  const labels=()=>Array.from(container.querySelectorAll('.call__lb'),el=>el.textContent)
  expect(labels()).toEqual(['Searched the library · 4 sources','Read 2 sources','Calculation checked',
    'Searched the library · 1 material'])
  change({...reply})
  expect(labels()).toHaveLength(4)
  change({...reply,bbInputUnavailable:true})
  expect(container.textContent).not.toMatch(/4 sources|Calculation checked|bbLocalEvidence|SKAZ local evidence/u)
})

it('makes a zero, incomplete and failed local search distinct and lets the user repeat the same question',()=>{
  const lang=document.documentElement.lang
  document.documentElement.lang='ru'
  try {
    const send = vi.fn(async()=>{})
    const input={text:'Что такое метеорит?',attachments:[],mentions:[],quotes:[]}
    const question={...message([]),id:'question',state:'done' as const,role:'user' as const,input}
    const view=(failed=false,partial=false,unavailable=false)=><TurnView engine="opencode" index={0} chatId="chat"
      last writable sendMessage={send} turn={{id:'turn',question:{...question,bbInputUnavailable:unavailable},answers:[
        {...message([text]), state:'done',bbAssistant:{turnId:'a',fragments:[],
          bbLocalEvidence:{matched:0,read:0,failed,partial,verified:false}}}]}}/>
    const {container,rerender}=render(view())
    fireEvent.click(container.querySelector('button.th__sum')!)
    expect(container.textContent).toContain('Совпадений нет')
    expect(container.textContent).not.toMatch(/0 источников|0 материалов|Ошибка/u)
    rerender(view(false,true))
    expect(container.textContent).toContain('Поиск завершён частично')
    expect(container.textContent).not.toContain('Совпадений нет')
    rerender(view(true,false,true))
    expect(screen.queryByRole('button',{name:'Повторить вопрос'})).toBeNull()
    rerender(view(true))
    expect(container.textContent).toContain('Поиск в библиотеке недоступен')
    expect(container.textContent).not.toContain('Совпадений нет')
    fireEvent.click(screen.getByRole('button',{name:'Повторить вопрос'}))
    expect(send).toHaveBeenCalledExactlyOnceWith(input.text)
  } finally {document.documentElement.lang=lang}
})

it.each([
  ['a phrase',{kind:'text',message_id:'answer-1',text:'A comparison',intent:'explain'},'«A comparison»'],
  ['a block',{kind:'block',message_id:'answer-1',block_id:'b1',title:null,items:[{id:'1',label:'Tea'},{id:'2',label:'Coffee'}]},'«Tea, Coffee»'],
] as const)('shows %s the question is about before and after it is sent',(_name,selection,label) => {
  const input = {text:'Explain this in more detail.',attachments:[],mentions:[],quotes:[],
    selection:selection.kind === 'text' ? selection : {...selection,items:[...selection.items]}}
  const show = vi.fn()
  window.addEventListener('paper:pin-show',event => {show(event.detail.messageId)},{once:true})
  const {rerender} = render(<PendingTurn pending={{text:input.text,input,begin:performance.now(),started:Date.now()}}/>)
  expect(screen.getByRole('button',{name:label})).toBeTruthy()
  rerender(<TurnView turn={{id:'turn',answers:[],question:{...message([]),id:'q',role:'user',state:'done',input}}}
    index={0} last chatId="chat" engine="codex" writable onStop={vi.fn()}/>)
  fireEvent.click(screen.getByRole('button',{name:label}))
  expect(show).toHaveBeenCalledExactlyOnceWith('answer-1')
})
