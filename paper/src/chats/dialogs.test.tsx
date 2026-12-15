import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useState } from 'react'
import type { ReactNode } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import type { toast as showToast } from '../core'
import { ChangeDialog } from './dialogs'
import type { Entry } from './model'

const { bbChat, toast, report } = vi.hoisted(() => ({
  bbChat: vi.fn(), toast: vi.fn<typeof showToast>(), report: vi.fn(),
}))
vi.mock('../core', () => ({
  api: { bbChat }, toast, report, invalidate: vi.fn(), go: vi.fn(),
  Dialog: ({ children }: { children: ReactNode }) => <div role="dialog">{children}</div>,
}))
vi.mock('./answer', () => ({ citationList: vi.fn() }))

const entry = (id: string, archived = false): Entry => ({
  id, title: id, archived, engine: 'codex', model: null, effort: null, created_at: '', updated_at: '',
  state: 'idle', pinned: false, unread: false, recording_material_id: null, last_preview: '', folder_ids: [],
})
const refused = { kind: 'error', code: 'BB_DELETE_UNAVAILABLE', message: 'Engine unavailable.' }
const confirmed = (chatId: string) => ({ op: 'deleteArchived', chatId, confirmed: true })
const removed = vi.fn()
function Confirm({ rows }: { rows: Array<Entry> }) {
  const [open, setOpen] = useState(true)
  return open ? <ChangeDialog kind="delete" rows={rows} onClose={() => setOpen(false)}/> : null
}
function submit(...rows: Array<Entry>) {
  window.addEventListener('paper:chats-removed', removed)
  render(<Confirm rows={rows} />)
  fireEvent.click(screen.getByRole('button', { name: 'Delete permanently' }))
}
afterEach(() => {
  window.removeEventListener('paper:chats-removed', removed)
  vi.resetAllMocks()
})

it('closes after archiving and retries just the failed deletion without archiving again', async () => {
  bbChat.mockResolvedValueOnce({ kind:'done' }).mockResolvedValueOnce(refused).mockResolvedValue({ kind:'done' })
  submit(entry('one'))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(removed).not.toHaveBeenCalled()
  expect(toast).toHaveBeenCalledWith('Moved to Archive. Couldn’t delete it: Engine unavailable.', 'error',
    expect.objectContaining({ label: 'Try again' }))
  await toast.mock.calls[0]?.[2]?.onClick()
  expect(bbChat.mock.calls).toEqual([[{ op:'archive', chatId:'one' }], [confirmed('one')], [confirmed('one')]])
  expect(removed.mock.calls[0]?.[0].detail).toEqual(['one'])
})

it('stops a batch, reporting only completed deletions and retrying only the archived row', async () => {
  bbChat.mockResolvedValueOnce({ kind:'done' }).mockResolvedValueOnce(refused).mockResolvedValue({ kind:'done' })
  submit(entry('first', true), entry('second', true), entry('third', true))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(removed.mock.calls[0]?.[0].detail).toEqual(['first'])
  expect(toast).toHaveBeenCalledWith(expect.stringContaining('Deleted 1 of 3 chats.'), 'error',
    expect.objectContaining({ label: 'Try again' }))
  await toast.mock.calls[0]?.[2]?.onClick()
  expect(bbChat.mock.calls).toEqual([[confirmed('first')], [confirmed('second')], [confirmed('second')]])
  expect(removed.mock.calls[1]?.[0].detail).toEqual(['second'])
})

it('keeps the confirmation open on archive failure and offers no delete-only retry', async () => {
  bbChat.mockResolvedValue(refused)
  submit(entry('busy'))
  await waitFor(() => expect(report).toHaveBeenCalledOnce())
  expect(screen.getByRole('dialog')).toBeTruthy()
  expect(toast).not.toHaveBeenCalled()
  expect(bbChat.mock.calls).toEqual([[{ op:'archive', chatId:'busy' }]])
})
