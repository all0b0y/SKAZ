import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeAll, expect, it, vi } from 'vitest'
import type { Draft } from '../chats/model'
import Composer from './index'

vi.mock('../core', () => ({
  useRoute: () => ({ p: {} }), useData: () => ({ data: 'same' }), useLook: () => ({}), Icon: () => null,
  openReader: vi.fn(), report: vi.fn(), toast: vi.fn(), get: vi.fn(), mark: vi.fn(), go: vi.fn(),
}))
vi.mock('./Focus', () => ({ useFocus: () => ({ ready: true, focus: { mode: 'library' }, sources: [] }) }))
vi.mock('./Picker', () => ({
  usePicker: () => ({ ready: true, enabled: true, providerId: 'codex', models: { data: [] } }),
  ChoiceLabel: () => null, Auth: () => null,
}))
vi.mock('./Usage', () => ({ Usage: () => null }))
vi.mock('./Animals', () => ({ Animals: () => null }))

beforeAll(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
})
afterEach(() => { vi.clearAllMocks() })

function field() {
  return screen.getAllByRole('textbox')[0] as HTMLTextAreaElement
}

it('keeps the unsent text of a new chat after the screen is left and opened again, until it is sent', async () => {
  const onSend = vi.fn<(draft: Draft) => Promise<void>>().mockResolvedValue(undefined)
  const first = render(<Composer home busy={false} onSend={onSend} onStop={vi.fn()} />)
  fireEvent.change(field(), { target: { value: 'Half a thought', selectionStart: 14 } })
  first.unmount()

  const again = render(<Composer home busy={false} onSend={onSend} onStop={vi.fn()} />)
  expect(field().value).toBe('Half a thought')

  fireEvent.keyDown(field(), { key: 'Enter' })
  await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1))
  expect(onSend.mock.calls[0]?.[0].input.text).toBe('Half a thought')
  again.unmount()

  render(<Composer home busy={false} onSend={onSend} onStop={vi.fn()} />)
  expect(field().value).toBe('')
})

it('forgets a first message that moved to its new chat before the editor could clear', async () => {
  let view: ReturnType<typeof render> | undefined
  const onSend = vi.fn<(draft: Draft) => Promise<void>>().mockImplementation(async () => { view?.unmount() })
  view = render(<Composer home busy={false} onSend={onSend} onStop={vi.fn()} />)
  fireEvent.change(field(), { target: { value: 'Sent at once', selectionStart: 12 } })
  fireEvent.keyDown(field(), { key: 'Enter' })
  await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1))
  await Promise.resolve()

  render(<Composer home busy={false} onSend={onSend} onStop={vi.fn()} />)
  expect(field().value).toBe('')
})
