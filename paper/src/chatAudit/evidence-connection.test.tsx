import { render } from '@testing-library/react'
import type { ReactNode } from 'react'
import { expect, it, vi } from 'vitest'
import Rich from '../shared/rich'
import { Answer, AnswerSources } from '../chats/answer'
import { copyTextOfAnswers } from '../chats/model'
import { fake } from './fakes'

vi.mock('../shared/metrics', () => ({ mark: vi.fn(), flushTimings: vi.fn() }))
vi.mock('../shared/markdown', async load => ({ ...await load<object>(),
  Formatted: (props: { text: string; marks?: ReadonlyArray<ReactNode> }) => <Rich {...props} inline={false} /> }))
vi.mock('../chats/blocks', () => ({ AnswerBlock: () => null }))
vi.mock('../chats/question', () => ({ ClosedQuestion: () => null }))
vi.hoisted(() => { vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} })) })

const citation = (id: string, title: string) => ({ material_id: id, seg: 1, available: true, material_title: title,
  start_ms: 0, end_ms: 5000, page: null, quote: null, index: null, deleted_at: null, created_at: null, year: null,
  by: null, site: null })

const message = fake<Parameters<typeof Answer>[0]['message']>({ id: 'a', role: 'assistant', seq: 1, engine: 'codex', created_at: '2026-01-01T00:00:00Z', model: null,
  state: 'done', failure: null, saved_page_id: null, input: null, parts: [
    { type: 'text', text: 'Есть связь между папками.\n' },
    { type: 'connection', inference: 'Значит, энтропия объясняет оба случая.', page: null, folders: [
      { folder_id: 'f1', folder_name: 'Физика', text: 'ФИЗИКА говорит про тепловую смерть.', citation: citation('mat-a', 'Лекция физики') },
      { folder_id: 'f2', folder_name: 'Информатика', text: 'ИНФОРМАТИКА говорит про сжатие.', citation: citation('mat-b', 'Лекция информатики') },
    ] },
  ] })

it('shows both cited sides of a connection, counts their sources and copies them', () => {
  const { container } = render(<AnswerSources messages={[message]}><Answer message={message} chatId="c" writable /></AnswerSources>)
  const screen = container.textContent ?? ''
  const copied = copyTextOfAnswers([message], 'c')
  expect.soft(screen).toContain('ФИЗИКА говорит про тепловую смерть.')
  expect.soft(screen).toContain('2 sources')
  expect.soft(copied).toContain('энтропия объясняет оба случая')
})
