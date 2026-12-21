import { act, fireEvent, render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { expect, it, vi } from 'vitest'
import type { BbChatMessage, KbCitation, KbMessagePart } from '../types'
import Rich from '../shared/rich'
import { Answer, AnswerSources } from './answer'
import { CanvasTurn } from './canvas/state'
import { Selection } from './controls'
import { copyTextOfAnswers, textOf } from './model'
import { beginTurnTiming } from './turnTiming'
import { mark } from '../shared/metrics'

vi.mock('../shared/metrics',()=>({mark:vi.fn(),flushTimings:vi.fn()}))
vi.mock('../shared/markdown', async load => ({ ...await load<{prepareMarkdown: () => void}>(),
  Formatted: (props: { text: string; marks?: ReadonlyArray<ReactNode> }) => <Rich {...props} inline={false} /> }))
vi.mock('./blocks', () => ({ AnswerBlock: () => null }))
vi.mock('./question', () => ({ ClosedQuestion: () => null }))
vi.hoisted(() => { vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} })) })

const citation: KbCitation = { material_id: 'mat-a', seg: 3, available: true, material_title: 'Лекция 3', start_ms: 0, end_ms: 5000,
  page: null, quote: 'слова', index: null, deleted_at: null, created_at: null, year: null, by: null, site: null }
const cite: KbMessagePart = { type: 'cite', citation }
const text = (value: string): KbMessagePart => ({ type: 'text', text: value })

it('CH-38 observes a short answer even when the completion snapshot initially has no body', () => {
  const message: BbChatMessage = { id:'answer',role:'assistant',seq:2,engine:'codex',created_at:'',model:null,
    state:'done',parts:[],failure:null,saved_page_id:null,input:null,bbAssistant:{turnId:'turn',requestId:'r',
      startedAt:200,completedAt:880,fragments:[]} }
  vi.useFakeTimers({now:900})
  const rect=vi.spyOn(HTMLElement.prototype,'getBoundingClientRect').mockReturnValue(new DOMRect(10,20,100,32))
  try {
    beginTurnTiming('c','r',100).accept('c',true)
    const view=render(<Answer message={message} chatId="c" writable/>)
    act(()=>{vi.advanceTimersByTime(50)})
    expect(mark).not.toHaveBeenCalledWith('P36.codex',expect.anything(),expect.anything())
    view.rerender(<Answer message={{...message,parts:[text('Готово.')]}} chatId="c" writable/>)
    act(()=>{vi.advanceTimersToNextFrame();vi.advanceTimersToNextFrame()})
    const elapsed=Date.now()-100
    expect(mark).toHaveBeenCalledWith('P36.codex',elapsed,{queued:true,startMs:100,firstMs:elapsed,doneMs:780})
  } finally {
    rect.mockRestore()
    vi.useRealTimers()
  }
})

function show(parts: Array<KbMessagePart>, fragments?: NonNullable<BbChatMessage['bbAssistant']>['fragments']) {
  const message: BbChatMessage = { id: 'answer', role: 'assistant', seq: 1, engine: 'codex', created_at: '2026-01-01T00:00:00.000Z', model: null,
    state: 'done', parts, failure: null, saved_page_id: null, input: null, ...(fragments && { bbAssistant: { turnId: 't', fragments } }) }
  const { container } = render(<div className="ch-col"><div className="msg--asst" data-message-id={message.id}>
    <AnswerSources messages={[message]}><Answer message={message} chatId="c" writable /></AnswerSources>
  </div></div>)
  const body = container.querySelector('.kb-md')
  if (!body) {throw new Error('Expected an answer')}
  return { body, message, root: container.querySelector<HTMLDivElement>('.ch-col') }
}

it('keeps one plain notice per group of unavailable web citations in the answer and on copy', () => {
  const native = '\uE200cite\uE202turn0search0\uE201'
  const markers = '⟦w:wp-aaaaaaaaaaaa⟧⟦w:wp-bbbbbbbbbbbb⟧, ' + native + ' citeturn1view1'
  const { body, message } = show([text('One ' + markers + '. Two ' + native + native + '.')])
  const expected = 'One [Web source unavailable]. Two [Web source unavailable].'
  expect(body.textContent).toBe('One Web source unavailable. Two Web source unavailable.')
  expect(body.querySelector('a, button')).toBeNull()
  expect(copyTextOfAnswers([message], 'c')).toBe(expected)
})

it.each(['done','cancelled','interrupted'] as const)('renders and copies the knowledge label after reopening a %s answer', state => {
  const prefix = '⟦knowledge⟧План на 2 часа'
  const raw = prefix + (state === 'done' ? '' : '\n\n```skaz-canvas\n{"updateComponents":')
  const message: BbChatMessage = { id: 'reopen', role: 'assistant', seq: 1, engine: 'opencode', created_at: '',
    model: null, state, parts: [text(raw)], failure: null, saved_page_id: null, input: null }
  const view = render(<Answer message={message} chatId="reopen" writable />)
  expect(view.container.querySelector('.kb-cite.is-own')?.textContent).toBe('General knowledge')
  expect(view.container.textContent).toContain('План на 2 часа')
  expect(view.container.textContent).not.toMatch(/⟦|updateComponents/u)
  view.unmount()
  const copy = copyTextOfAnswers([message], 'reopen')
  expect(copy).toContain('General knowledge')
  expect(copy).toContain('План на 2 часа')
  expect(copy).not.toMatch(/⟦|updateComponents/u)
})

it('keeps literal knowledge markers in Markdown code while projecting raw and typed labels identically', () => {
  const code = '\n\n`⟦knowledge⟧`\n\n```text\n⟦knowledge⟧\n```\n\n    ⟦knowledge⟧'
  const raw = show([text('⟦knowledge⟧## Итог' + code)])
  const typed = show([{type:'knowledge'},text('## Итог' + code)])
  expect(raw.body.innerHTML).toBe(typed.body.innerHTML)
  expect(raw.body.querySelector('h2')?.textContent?.trim()).toBe('Итог')
  expect([...raw.body.querySelectorAll('code')].map(c=>c.textContent)).toEqual(Array(3).fill('⟦knowledge⟧'))
  expect(copyTextOfAnswers([raw.message], 'c')).toBe(copyTextOfAnswers([typed.message], 'c'))
  expect(copyTextOfAnswers([raw.message], 'c')).toContain('## Итог' + code)
})

it('localises the recovered marker and clipboard without changing the original message', () => {
  const lang = document.documentElement.lang
  document.documentElement.lang = 'ru'
  try {
    const message: BbChatMessage = { id:'ru',role:'assistant',seq:2,engine:'opencode',created_at:'',model:null,
      state:'cancelled',parts:[text('⟦knowledge⟧План')],failure:null,saved_page_id:null,input:null }
    const view = render(<CanvasTurn chatId="ru" turnId="t" language="ru">
      <Answer message={message} chatId="ru" writable />
    </CanvasTurn>)
    expect(view.container.querySelector('.kb-cite.is-own')?.textContent).toBe('Из общих знаний')
    expect(copyTextOfAnswers([message], 'ru')).toBe('[Из общих знаний]\n\nПлан')
    expect(message.parts).toEqual([text('⟦knowledge⟧План')])
  } finally {document.documentElement.lang = lang}
})

it('never shows a declaration cut short by Stop outside of code', () => {
  const literal = 'Так выглядит `⟦know`.'
  for (let end=1;end<'⟦knowledge⟧'.length;end++) {
    const {body,message} = show([text(literal+' ⟦knowledge⟧'.slice(0,end+1))])
    expect(body.textContent?.trim()).toBe('Так выглядит ⟦know.')
    expect(copyTextOfAnswers([message],'c')).toBe(literal)
  }
})

it('keeps one list when its items have citations', () => {
  const { body } = show([text('1. Первый факт '), cite, text('.\n2. Второй факт '), cite, text('.')])
  expect(body.querySelectorAll('ol')).toHaveLength(1)
  expect([...body.querySelectorAll('li')].map(li => li.querySelectorAll('.kb-cite').length)).toEqual([1, 1])
})

it('keeps bold text and tables whole around a citation', () => {
  const bold = show([text('**Энтропия растёт '), cite, text('** всегда.')]).body
  expect(bold.querySelector('strong .kb-cite')).toBeTruthy()
  expect(bold.textContent).not.toContain('*')
  const table = show([text('| А | Б |\n|---|---|\n| раз '), cite, text(' | два |\n| три | четыре |')]).body
  expect(table.querySelectorAll('tbody tr')).toHaveLength(2)
  expect(table.textContent).not.toContain('|')
})

it('separates the messages an agent wrote before and after a tool call, on the screen and in a copy', () => {
  const { body, message } = show([text('Проверю каждого.'), text('## Вывод'), text('Инструмент ответил.')], [
    { id: 'a', sourceSeqStart: 1, sourceSeqEnd: 1, partStart: 0, partEnd: 1 },
    { id: 'b', sourceSeqStart: 2, sourceSeqEnd: 2, partStart: 1, partEnd: 2 },
    { id: 'c', sourceSeqStart: 3, sourceSeqEnd: 3, partStart: 2, partEnd: 3 },
  ])
  expect([...body.children].map(node => node.tagName)).toEqual(['P', 'H2', 'P'])
  expect(textOf(message)).toBe('Проверю каждого.\n\n## Вывод\n\nИнструмент ответил.')
})


it('opens the selected passage’s wiki paragraph even with a material earlier in the same paragraph', () => {
  const { body, root } = show([text('Earlier result '), cite, text('. Selected sentence. '),
    { type: 'page', page: { id: 'pg-fact', title: 'Facts', kind: 'concept' }, block_id: 'c-fact' }])
  render(<Selection chatId="chat" screen={{ current: root }} />)
  const selected = body.querySelector('[data-page]')?.previousSibling
  const selection = window.getSelection()
  if (!selected || !selection) {throw new Error('Expected a selectable passage before the wiki citation')}
  const range = document.createRange()
  range.selectNodeContents(selected)
  Object.defineProperty(range, 'getBoundingClientRect', { value: () => new DOMRect(10, 10, 150, 20) })
  selection.removeAllRanges()
  selection.addRange(range)
  const picked = vi.fn()
  window.addEventListener('paper:pin', picked, { once: true })
  fireEvent.mouseUp(body)
  fireEvent.click(screen.getByRole('button', { name: 'Where from?' }))
  expect(picked).toHaveBeenCalledWith(expect.objectContaining({
    detail: expect.objectContaining({ chatId: 'chat', messageId: 'answer', ask: 'where',
      cite: { kind: 'wiki', id: 'pg-fact', seg: 'c-fact' } }),
  }))
})

it('shows a changed quote status even for repeated references to the same location', () => {
  const {body}=show([text('Reading '),{type:'cite',citation:{...citation,quote_status:'matched',claim_status:'unverified'}},
    {type:'cite',citation:{...citation,quote:null,quote_status:'mismatch',claim_status:'unverified'}}])
  expect(body.querySelectorAll('button.kb-cite')).toHaveLength(2)
  expect(body.textContent).toContain('Quote mismatch')
  expect(body.querySelector('button.kb-cite')?.getAttribute('title')).toContain('claim has not been verified')
})
