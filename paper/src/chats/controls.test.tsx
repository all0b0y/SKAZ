import { fireEvent, render, screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { Queue } from './controls'
import { chatRequest } from './model'

vi.mock('../core', () => ({
  Icon: () => null, invalidate: vi.fn(), report: vi.fn(),
  useData: () => ({ data: [{ id: 'held', text: 'Pending question' }], reload: vi.fn() }),
}))
vi.mock('./reference', () => ({ PinActions: () => null }))
vi.mock('./model', () => ({ chatRequest: vi.fn() }))

it('offers Send now immediately when reopening an idle chat with a queue', () => {
  render(<Queue id="chat" idle />)
  expect(screen.getByRole('button', {name: /Queued/}).getAttribute('aria-expanded')).toBe('true')
  fireEvent.click(screen.getByRole('button', {name: 'Send now'}))
  expect(chatRequest).toHaveBeenCalledWith({ op: 'queueSend', chatId: 'chat', queuedId: 'held' })
})
