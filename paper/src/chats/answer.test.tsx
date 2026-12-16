import { fireEvent, render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { expect, it, vi } from 'vitest'
import type { BbChatMessage, KbCitation, KbMessagePart } from '../types'
import Rich from '../shared/rich'
import { Answer, AnswerSources } from './answer'
import { Selection } from './controls'
import { textOf } from './model'

vi.mock('../shared/markdown', async load => ({ ...await load<{prepareMarkdown: () => void}>(),
  Formatted: (props: { text: string; marks?: ReadonlyArray<ReactNode> }) => <Rich {...props} inline={false} /> }))
vi.mock('./blocks', () => ({ AnswerBlock: () => null }))
vi.mock('./question', () => ({ ClosedQuestion: () => null }))
vi.hoisted(() => { vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} })) })

const citation: KbCitation = { material_id: 'mat-a', seg: 3, available: true, material_title: 'Лекция 3', start_ms: 0, end_ms: 5000,
  page: null, quote: 'слова', index: null, deleted_at: null, created_at: null, year: null, by: null, site: null }
const cite: KbMessagePart = { type: 'cite', citation }
const text = (value: string): KbMessagePart => ({ type: 'text', text: value })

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
