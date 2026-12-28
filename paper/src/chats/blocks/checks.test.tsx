import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { go, invalidate, report, send } from '../../core'
import type { KbAnswerBlockPart, KbSelfCheckBlock } from '../../types'
import Gaps from './gaps'
import SelfCheck from './self_check'

const { shelf } = vi.hoisted(() => ({ shelf: vi.fn() }))
vi.mock('../../core', () => ({
  go: vi.fn(), invalidate: vi.fn(), report: vi.fn(), send: vi.fn(), toast: vi.fn(), Icon: () => null,
  Popover: ({ label, children }: { label: string; children: ReactNode }) =>
    <div role="dialog" aria-label={label}>{children}</div>,
}))
vi.mock('../../study/Shelf', () => ({ useShelf: shelf }))
vi.mock('../../study/NewDeck', () => ({ default: ({ onClose }: { onClose: () => void }) =>
  <button type="button" onClick={onClose}>Finish deck</button> }))
afterEach(() => vi.resetAllMocks())

const check: KbSelfCheckBlock = {
  kind: 'self_check', title: null, id: 'q', question: 'Which activity is retrieval practice?',
  options: ['Reread', 'Recall', 'Highlight'], answer: 1, why: 'Retrieve the ideas from memory.',
  src: [0], agent: false,
}
const part: KbAnswerBlockPart = {
  type: 'answer_block', id: 'exercise', state: 'ready', block: check,
  sources: [], hidden: 0, error: null, raw: null, beside: false, link: null, markdown: null,
}
const rows = [{ page_id: 'pg-1', title: 'Chapter one' }, { page_id: 'pg-2', title: 'Chapter two' }]

it('reveals the result and source on choice, and adds the correct answer only to the chosen deck', async () => {
  shelf.mockReturnValue({ ready: true, rows })
  render(<SelfCheck part={part} block={check} refs={() => <span>Reference</span>} />)
  expect(screen.getByRole('heading', { name: check.question })).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Add to a deck' })).toBeNull()
  const wrong = screen.getByRole('button', { name: /Reread/ })
  const correct = screen.getByRole('button', { name: /Recall/ })
  fireEvent.click(wrong)
  expect(wrong.getAttribute('data-r')).toBe('no')
  expect(within(wrong).getByText('Your answer')).toBeTruthy()
  expect(correct.getAttribute('data-r')).toBe('yes')
  expect(within(correct).getByText('Right')).toBeTruthy()
  expect(screen.getByText('Reference')).toBeTruthy()
  expect(shelf).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Add to a deck' }))
  expect(shelf).toHaveBeenCalledWith('decks')
  expect(send).not.toHaveBeenCalled()
  const select = screen.getByRole('button', { name: 'Chapter two' })
  const problem = new Error('Try again')
  vi.mocked(send).mockRejectedValueOnce(problem).mockResolvedValueOnce(undefined)
  fireEvent.click(select)
  await waitFor(() => expect(report).toHaveBeenCalledWith(problem))
  expect(invalidate).not.toHaveBeenCalled()
  fireEvent.click(select)
  await waitFor(() => expect(invalidate).toHaveBeenCalledWith('study'))
  expect(send).toHaveBeenLastCalledWith('POST', '/kb/paper/study/decks/pg-2/cards', {
    question: check.question, answer: 'Recall — Retrieve the ideas from memory.',
  })
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.getByText('Card added')).toBeTruthy()
})

it('makes a deck with this card from an empty shelf and keeps the answer when it fails', async () => {
  shelf.mockReturnValue({ ready: true, rows: [] })
  const problem = new Error('Try again')
  vi.mocked(send).mockRejectedValueOnce(problem).mockResolvedValueOnce({ page_id: 'pg-new', title: 'Cards from chats' })
  render(<SelfCheck part={part} block={check} refs={() => null} />)
  fireEvent.click(screen.getByRole('button', { name: /Recall/ }))
  expect(screen.queryByText('Your answer')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Add to a deck' }))
  fireEvent.click(screen.getByRole('button', { name: 'New deck' }))
  await waitFor(() => expect(report).toHaveBeenCalledWith(problem))
  expect(screen.getByText('Right')).toBeTruthy()
  expect(screen.queryByText('Card added')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'New deck' }))
  await waitFor(() => expect(screen.getByText('Card added')).toBeTruthy())
  expect(send).toHaveBeenLastCalledWith('POST', '/kb/paper/study/decks', { title: 'Cards from chats',
    question: check.question, answer: 'Recall — Retrieve the ideas from memory.' })
})

it('offers the precise Explore query for each gap only after Find sources', () => {
  const items = [
    { id: 'g1', text: 'What age?', query: 'age groups', src: [], agent: true },
    { id: 'g2', text: 'How long?', query: 'study duration', src: [0], agent: false },
  ]
  const block = { kind: 'gaps', title: null, items } as const
  render(<Gaps part={{ ...part, block }} block={block} refs={() => <span>Reference</span>} />)
  expect(go).not.toHaveBeenCalled()
  expect(screen.getAllByText('Reference')).toHaveLength(1)
  const buttons = screen.getAllByRole('button', { name: 'Find sources' })
  expect(buttons).toHaveLength(2)
  fireEvent.click(buttons[1]!)
  expect(go).toHaveBeenCalledExactlyOnceWith('explore', { q: 'study duration' })
})
