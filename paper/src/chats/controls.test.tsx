import { fireEvent, render, screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { Queue, Selection } from './controls'
import { chatRequest } from './model'
import { toast } from '../core'

const fixture = vi.hoisted(() => ({
  data: [{ id: 'held', text: 'Pending question' }], reload: vi.fn(), error: null as Error | null,
}))

vi.mock('../core', () => ({
  Icon: () => null, invalidate: vi.fn(), report: vi.fn(), toast: vi.fn(),
  useData: () => fixture,
}))
vi.mock('./reference', () => ({
  PinActions: ({choose}: {choose:(action:'where')=>void}) => <button type="button" onClick={() => choose('where')}>Where from?</button>,
}))
vi.mock('./model', () => ({ chatRequest: vi.fn() }))

it('offers Send now and confirms when it remains queued', async () => {
  vi.mocked(chatRequest).mockResolvedValueOnce({kind: 'done', delivery: 'queued'})
  render(<Queue id="chat" idle />)
  expect(screen.getByRole('button', {name: /Queued/}).getAttribute('aria-expanded')).toBe('true')
  fireEvent.click(screen.getByRole('button', {name: 'Send now'}))
  expect(chatRequest).toHaveBeenCalledWith({ op: 'queueSend', chatId: 'chat', queuedId: 'held' })
  expect((await screen.findByRole('status')).textContent).toMatch(/still queued/i)
})

it('distinguishes a failed queue read from an empty queue and offers reload', () => {
  fixture.error = new Error('Could not read queue')
  render(<Queue id="chat" idle />)
  expect(screen.getByRole('alert').textContent).toMatch(/Could not read queue/)
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  expect(fixture.reload).toHaveBeenCalled()
  fixture.error = null
})

it('navigates a saved quote in an archived chat and explains a missing source', () => {
  const current = document.createElement('div')
  current.innerHTML = '<div class="msg--asst" data-message-id="a"><p class="kb-md">Source</p></div>'
  const row = current.querySelector('div')!
  row.scrollIntoView = vi.fn()
  render(<Selection screen={{ current }} chatId="archive" readOnly />)
  window.dispatchEvent(new CustomEvent('paper:pin-show', { detail: { messageId: 'a' } }))
  expect(row.scrollIntoView).toHaveBeenCalled()
  window.dispatchEvent(new CustomEvent('paper:pin-show', { detail: { messageId: 'missing' } }))
  expect(toast).toHaveBeenCalledWith(expect.stringMatching(/unavailable/i))
})

it('does not stage a new quote when the selected passage has no citation', () => {
  const root = document.createElement('div')
  root.innerHTML = '<div class="ch-col"><div class="msg--asst" data-message-id="a"><p class="kb-md">A sentence.</p></div></div>'
  document.body.append(root)
  const text = root.querySelector('p')!
  const range = document.createRange()
  range.selectNodeContents(text.firstChild!)
  Object.defineProperty(range, 'getBoundingClientRect', {value:() => new DOMRect(20,10,120,30)})
  const stage = vi.fn()
  window.addEventListener('paper:pin',stage)
  try {
    render(<Selection screen={{current:root}} chatId="chat" />)
    window.getSelection()?.removeAllRanges()
    window.getSelection()?.addRange(range)
    fireEvent.mouseUp(text)
    fireEvent.click(screen.getByText('Where from?'))
    expect(stage).not.toHaveBeenCalled()
    expect(toast).toHaveBeenCalledWith('There is no citation in this passage.')
  } finally {
    window.removeEventListener('paper:pin',stage)
    root.remove()
  }
})
