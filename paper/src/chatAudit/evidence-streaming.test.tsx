import { render } from '@testing-library/react'
import type { ReactNode } from 'react'
import { expect, it, vi } from 'vitest'
import Rich from '../shared/rich'
import { LiveText, StreamingText } from '../chats/stream'
import { fake } from './fakes'

vi.mock('../shared/metrics', () => ({ mark: vi.fn(), flushTimings: vi.fn() }))
vi.mock('../shared/markdown', async load => ({ ...await load<object>(), prepareMarkdown: () => {},
  Formatted: (props: { text: string; marks?: ReadonlyArray<ReactNode>; inline?: boolean }) => <Rich {...props} inline={!!props.inline} /> }))
vi.mock('../chats/blocks', () => ({ AnswerBlock: () => null }))
vi.hoisted(() => { vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} })) })

it('keeps web and wiki references of a finished paragraph while the answer goes on', () => {
  const answer = fake<Parameters<typeof StreamingText>[0]['answer']>({ id: 'a', role: 'assistant', seq: 2, engine: 'codex', created_at: '2026-01-01T00:00:00Z', model: null,
    state: 'streaming', failure: null, saved_page_id: null, input: null,
    bbAssistant: { turnId: 't', fragments: [{ id: 'f1', partStart: 0, partEnd: 4, sourceSeqStart: 1, sourceSeqEnd: 2 }] },
    parts: [
      { type: 'text', text: 'Подробности есть в ' },
      { type: 'web_cite', id: 'wp-aaaaaaaaaaaa', title: 'документации asyncio', url: 'https://docs.python.org/3/', text: 't', fetched_at: '' },
      { type: 'text', text: ' и на странице ' },
      { type: 'page', page: { id: 'pg-1', kind: 'concept', title: 'Отмена задач' }, block_id: null, available: true },
    ] })
  const { container } = render(<StreamingText bus={new LiveText()} answer={answer} stopped={false} />)
  expect.soft(container.textContent).toContain('документации asyncio')
  expect.soft(container.querySelectorAll('[data-page]').length).toBe(1)
})
