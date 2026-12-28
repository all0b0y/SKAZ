import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import type { BbChatMessage } from '../types'
import { FindBar, findText } from './history'
import { chatTitle, copy, copyTextOfAnswers, copyTextOfQuestion, textOf } from './model'
import { AnswerActions } from './reference'
import { visibleCanvasText } from './canvas/state'

vi.mock('../core', () => ({ Icon: () => null, toast: vi.fn() }))
vi.mock('./canvas/state', {spy:true})

function message(parts: BbChatMessage['parts']): BbChatMessage {
  return { id: 'answer', role: 'assistant', seq: 2, created_at: '2026-12-20', state: 'done',
    engine: 'codex', model: null, input: null, failure: null, parts, saved_page_id: null }
}

it('keeps literal titles on read, including multiple genuine prefixes', () => {
  expect(chatTitle('Branch of mathematics')).toBe('Branch of mathematics')
  expect(chatTitle('Branch of Branch of x')).toBe('Branch of Branch of x')
  expect(chatTitle('')).toBe('Chat')
})

it('copies only a final answer and never writes a blank result to the clipboard', async () => {
  const answer = message([{ type: 'text', text: 'Working' }, { type: 'text', text: 'Answer' }])
  answer.bbAssistant = {turnId: 'turn', fragments: [
    {id:'a',phase:'commentary',sourceSeqStart:1,sourceSeqEnd:1,partStart:0,partEnd:1},
    {id:'b',phase:'final',sourceSeqStart:2,sourceSeqEnd:2,partStart:1,partEnd:2},
  ]}
  expect(copyTextOfAnswers([answer], 'chat')).toBe('Answer')
  expect(textOf(answer)).toBe('Answer')
  expect(copyTextOfAnswers([{...answer,parts:answer.parts.slice(0,1)}], 'chat')).toBe('')
  expect(copyTextOfAnswers([message([])], 'chat')).toBe('')
  await expect(copy('   ')).rejects.toThrow('nothing to copy')
  render(<AnswerActions i={0} />)
  expect(screen.getByLabelText('Copy answer').hasAttribute('disabled')).toBe(true)
})

it('names captionless files in copies and disables copy without a verified name', () => {
  const input = { attachments: ['id'], text: '', mentions: [], quotes: [] }
  const question = { ...message([]), input, role: 'user' as const }
  expect(copyTextOfQuestion(question)).toBe('')
  question.parts.push({ type: 'file', id: 'id', name: 'Notes.pdf', mime_type: 'application/pdf', size: 1024 })
  expect(copyTextOfQuestion(question)).toBe('Attachment · Notes.pdf')
})

it('uses current values from the owning segment and excludes internal canvas data from copied text', () => {
  const raw = ['Before', '```skaz-canvas', '{"component":"internal"}', '```', 'Between',
    '~~~skaz-canvas', '{}', '~~~', 'After'].join('\n')
  const answer = {...message([{type:'text',text:raw}]),bbOriginChatId:'parent'}
  const read = vi.mocked(visibleCanvasText).mockReturnValueOnce('Amount 8').mockReturnValueOnce('Total 16')
  try {
    expect(copyTextOfAnswers([answer], 'leaf')).toBe('Before\nAmount 8\nBetween\nTotal 16\nAfter')
    expect(read.mock.calls.map(([chatId,,index]) => [chatId,index])).toEqual([['parent',0],['parent',1]])
  } finally {read.mockRestore()}
  expect(copyTextOfAnswers([answer], 'leaf')).not.toContain('internal')
})

it('finds across formatting and skips controls, hidden text and unrelated paragraphs', () => {
  const root = document.createElement('div')
  root.innerHTML = '<div class="msg--asst"><div class="kb-md"><p>Важное <b>слово</b>.</p>' +
    '<p>Важное </p><p>слово</p><button>Важное слово</button><p hidden>Важное слово</p></div></div>'
  const hits = findText(root, 'важное слово')
  expect(hits.map(range => range.toString())).toEqual(['Важное слово'])
  root.innerHTML = '<p class="q">Price [a+b]? 🪙<button class="m50-tok--sent">@Plan</button>.</p>'
  expect(findText(root, '[a+b]? 🪙@Plan.').map(range => range.toString())).toEqual(['[a+b]? 🪙@Plan.'])
})

it('marks Find as busy only while the scan is loading older messages', () => {
  const props = {scroll:{current:document.createElement('div')}, revision:1, onScan:vi.fn(), onClose:vi.fn()}
  const view = render(<FindBar {...props} loading/>)
  expect(view.container.querySelector('.ch-find[aria-busy="true"] .animal-loader')).toBeTruthy()
  view.rerender(<FindBar {...props} loading={false}/>)
  expect(view.container.querySelector('.animal-loader')).toBeNull()
})

it('updates Find on streamed text without resetting the selected match', async () => {
  const current = document.createElement('div')
  current.scrollBy = vi.fn()
  const paragraph = document.createElement('p')
  paragraph.className = 'q'
  const text = document.createTextNode('Test test')
  paragraph.append(text)
  current.append(paragraph)
  const view = render(<FindBar scroll={{ current }} revision={1} onScan={vi.fn()} loading={false} onClose={vi.fn()} />)
  fireEvent.change(screen.getByLabelText('Find in this chat'), { target: { value: 'test' } })
  await screen.findByText('1 / 2')
  fireEvent.click(screen.getByLabelText('Next'))
  expect(screen.getByText('2 / 2')).toBeTruthy()
  text.appendData(' Test')
  await waitFor(() => expect(screen.getByText('2 / 3')).toBeTruthy())
  const earlier = document.createElement('p')
  earlier.className = 'q'
  earlier.textContent = 'Test'
  current.prepend(earlier)
  await screen.findByText('3 / 4')
  fireEvent.click(screen.getByLabelText('Previous'))
  expect(screen.getByText('2 / 4')).toBeTruthy()
  earlier.hidden = true
  await screen.findByText('1 / 3')
  view.unmount()
})
