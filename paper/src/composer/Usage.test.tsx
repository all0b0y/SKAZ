import type { ReactNode } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { BbUsage } from '../types'
import { Usage } from './Usage'

const mock = vi.hoisted(() => ({ usage: undefined as unknown, chat: vi.fn(), toast: vi.fn(), report: vi.fn(), invalidate: vi.fn() }))
vi.mock('../core', () => ({
  api: { bbChat: mock.chat }, get: vi.fn(), go: vi.fn(), Icon: () => null, toast: mock.toast, report: mock.report, invalidate: mock.invalidate,
  Popover: ({ children }: { children: ReactNode }) => <div role="dialog">{children}</div>,
  useData: (key: string | null) => ({ data: key?.endsWith(':parts') ? { parts: [] } : mock.usage }),
}))
vi.mock('./reference.js', async load => ({ ...await load<object>(), enter: vi.fn() }))

const size = (usedTokens: number): BbUsage => ({ total: null, last: null, context: { usedTokens, windowTokens: 1000 } })
beforeEach(() => { mock.usage = size(830); mock.chat.mockResolvedValue({ kind: 'done', delivery: 'sent' }) })
afterEach(() => { cleanup(); vi.clearAllMocks() })
const open = () => fireEvent.click(screen.getByRole('button', { name: /^Context/ }))

it('compacts the chat from the Context window instead of advising a new one', async () => {
  render(<Usage chatId="chat" canCompact />)
  open()
  expect(screen.getByRole('dialog').textContent).toContain('Almost full')
  expect(screen.getByRole('dialog').textContent).toContain('At 80% it compacts itself, between answers.')
  expect(screen.queryByText('New chat')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Compact now' }))
  await waitFor(() => expect(mock.chat.mock.calls).toEqual([[{ op: 'compact', chatId: 'chat' }]]))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(mock.toast).not.toHaveBeenCalled()
})

it('says when compacting waits for the answer, and names a refusal without calling it a failure', async () => {
  mock.chat.mockResolvedValueOnce({ kind: 'done', delivery: 'queued' })
  render(<Usage chatId="chat" canCompact />)
  open()
  fireEvent.click(screen.getByRole('button', { name: 'Compact now' }))
  await waitFor(() => expect(mock.toast).toHaveBeenCalledWith('Will compact after this answer'))
  mock.chat.mockResolvedValueOnce({ kind: 'error', code: 'BB_NOTHING_TO_COMPACT', message: 'Nothing to compact yet.' })
  open()
  fireEvent.click(screen.getByRole('button', { name: 'Compact now' }))
  await waitFor(() => expect(mock.toast).toHaveBeenLastCalledWith('Nothing to compact yet.'))
  expect(mock.report).not.toHaveBeenCalled()
  mock.chat.mockResolvedValueOnce({ kind: 'error', code: 'BB_CHAT_FAILED', message: 'Could not compact this chat. Try again.' })
  open()
  fireEvent.click(screen.getByRole('button', { name: 'Compact now' }))
  await waitFor(() => expect(mock.report).toHaveBeenCalledOnce())
})

it('shows no old size after a compaction and locks the button while one runs', () => {
  mock.usage = { total: null, last: null, context: null, compacted: true } satisfies BbUsage
  const view = render(<Usage chatId="chat" canCompact />)
  open()
  expect(screen.getByRole('dialog').textContent).toContain('The new size comes with the next answer')
  view.rerender(<Usage chatId="chat" canCompact compacting />)
  expect(screen.getByRole('button', { name: 'Compacting…' }).hasAttribute('disabled')).toBe(true)
})

it('keeps the advice to start a new chat for an agent that cannot compact', () => {
  render(<Usage chatId="chat" />)
  open()
  expect(screen.getByText('New chat')).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Compact now' })).toBeNull()
})
