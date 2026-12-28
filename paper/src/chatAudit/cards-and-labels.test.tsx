// Подписи, которые обещают то, что произойдёт, и карточка из вопроса ответа.
import './env'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import SelfCheck from '../chats/blocks/self_check'
import { Requests } from '../chats/decisions'
import { TurnView } from '../chats/turn'
import { invalidate, send } from '../core'
import type { KbAnswerBlockPart } from '../types'
import { fake } from './fakes'

const { shelf } = vi.hoisted(() => ({ shelf: vi.fn() }))
vi.mock('../core', () => ({ go: vi.fn(), invalidate: vi.fn(), report: vi.fn(), send: vi.fn(), toast: vi.fn(), mark: vi.fn(), Icon: () => null,
  useData: vi.fn(() => ({})), useIncrementalData: vi.fn(() => ({})),
  Popover: ({ label, children }: { label: string; children: ReactNode }) => <div role="dialog" aria-label={label}>{children}</div> }))
vi.mock('../study/Shelf', () => ({ useShelf: shelf }))
vi.mock('../chats/SaveAnswer', () => ({ AnswerFooter: () => null }))
vi.mock('../chats/question', () => ({ ClosedQuestion: () => null }))
vi.mock('../chats/dialogs', () => ({ linkTo: vi.fn() }))
vi.mock('../chats/answer', () => ({ Answer: () => null, AnswerSources: ({ children }: { children: ReactNode }) => <>{children}</>,
  WebLinks: ({ title, links }: { title: string; links: Array<unknown> }) => <div data-testid="weblinks">{title}:{links.length}</div> }))
Object.assign(globalThis, { ResizeObserver: class { observe() {} disconnect() {} unobserve() {} } })
afterEach(() => { cleanup(); vi.clearAllMocks(); localStorage.clear() })

const check = { kind: 'self_check' as const, title: null, id: 'q', question: 'Which activity is retrieval practice?',
  options: ['Reread', 'Recall'], answer: 1, why: 'Retrieve the ideas from memory.', src: [], agent: true }
const part = fake<KbAnswerBlockPart>({ type: 'answer_block', id: 'exercise', state: 'ready', block: check, sources: [], hidden: 0, error: null, raw: null,
  beside: false, link: null, markdown: null })

it('makes a deck with this very card when there are no decks yet', async () => {
  shelf.mockReturnValue({ ready: true, rows: [] })
  vi.mocked(send).mockResolvedValue({ page_id: 'pg-new', title: 'Cards from chats' })
  render(<SelfCheck part={part} block={check} refs={() => null}/>)
  fireEvent.click(screen.getByRole('button', { name: /Recall/ }))
  fireEvent.click(screen.getByRole('button', { name: 'Add to a deck' }))
  fireEvent.click(screen.getByRole('button', { name: 'New deck' }))
  await waitFor(() => expect(send).toHaveBeenCalledTimes(1))
  expect(send).toHaveBeenCalledWith('POST', '/kb/paper/study/decks', { title: 'Cards from chats', question: check.question,
    answer: 'Recall — Retrieve the ideas from memory.' })
  await waitFor(() => expect(screen.getByText('Card added')).toBeTruthy())
  expect(invalidate).toHaveBeenCalledWith('study')
})

const cite = (material_id: string, quote: string | null, available = true) => ({ type: 'cite', citation: { material_id, seg: 3, available, quote, material_title: 'L',
  start_ms: 1000, end_ms: 2000, page: null, index: null } })
it('gives the card the sources of the question', async () => {
  const block = { ...check, src: [0, 2, 1], agent: false }
  const cited = fake<KbAnswerBlockPart>({ ...part, block, sources: [cite('mat-1', 'Recall strengthens memory.'), { type: 'page', page: { id: 'pg', title: 'P' }, block_id: null }, cite('mat-2', null),
    cite('mat-3', 'Not cited here.')] })
  shelf.mockReturnValue({ ready: true, rows: [{ page_id: 'pg-1', title: 'Chapter one' }] })
  vi.mocked(send).mockResolvedValue(undefined)
  render(<SelfCheck part={cited} block={block} refs={() => null}/>)
  fireEvent.click(screen.getByRole('button', { name: /Recall/ }))
  fireEvent.click(screen.getByRole('button', { name: 'Add to a deck' }))
  fireEvent.click(screen.getByRole('button', { name: 'Chapter one' }))
  await waitFor(() => expect(send).toHaveBeenCalledTimes(1))
  expect(send).toHaveBeenCalledWith('POST', '/kb/paper/study/decks/pg-1/cards', { question: check.question, answer: 'Recall — Retrieve the ideas from memory.',
    citations: [{ material_id: 'mat-1', seg: 3, quote: 'Recall strengthens memory.' }, { material_id: 'mat-2', seg: 3 }] })
})

it('calls the consent of «Fix in wiki» by its name', () => {
  const item = { id: 'fix', kind: 'wiki_edit' as const, status: 'pending' as const, title: 'Entropy', detail: null, undoable: false, effect: null,
    decisions: ['allow', 'deny'], wikiFix: { before: 'grows', after: 'never decreases', reason: 'The lecture says so.' } }
  render(<Requests chatId="chat" decisions={{ native: [], resolved: [], product: [fake(item)] }} agent="Codex" onDecision={() => undefined}/>)
  const group = screen.getByRole('group')
  expect(group.querySelector('[data-decision="once"]')?.textContent).toBe('Fix in wiki')
  expect(group.querySelector('.perm__title')?.textContent).toContain('Entropy')
  expect(group.querySelector('.perm__title')?.textContent).not.toBe('Entropy')
})

const search = (id: string, url: string) => ({ id, kind: 'web_search' as const, status: 'allowed' as const, effect: 'applied', title: 'Web search', detail: null,
  undoable: false, decisions: [], webSearch: { query: id, engine: 'codex', searcher: null, science: false, browser: false, links: [{ title: url, url, site: 'example.com' }] } })
it('does not call search results the sources of the answer', () => {
  const answer = { id: 'a', seq: 1, role: 'assistant', engine: 'codex', state: 'done', model: null, failure: null, saved_page_id: null, input: null,
    created_at: '2026-01-01T00:00:00.000Z', parts: [{ type: 'text', text: 'Done.' }] }
  render(<TurnView index={0} last={false} chatId="chat" engine="codex" writable turn={{ id: 'turn', answers: [fake(answer)] }}
    decisions={{ native: [], resolved: [], product: fake([search('one', 'https://example.com/1'), search('two', 'https://example.com/2')]) }}/>)
  expect(screen.getByTestId('weblinks').textContent).toBe('Search results:2')
})

it('shows that the plan was changed together with the question', () => {
  const question = { id: 'q', seq: 1, role: 'user', engine: 'codex', state: 'done', model: null, failure: null, saved_page_id: null, bbPlanNote: 'reworded 1',
    created_at: '2026-01-01T00:00:00.000Z', parts: [{ type: 'text', text: 'Что такое энтропия?' }], input: null }
  const view = render(<TurnView index={0} last={false} chatId="chat" engine="codex" writable turn={{ id: 'turn', question: fake(question), answers: [] }}/>)
  expect(view.container.querySelector('.msg--user')?.textContent).toContain('Что такое энтропия?')
  expect(view.container.querySelector('.msg--user')?.textContent).toContain('Plan changed: reworded 1')
})
