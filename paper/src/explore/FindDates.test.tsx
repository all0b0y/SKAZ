import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { invalidate, send } from '../core'
import { FindDates } from './FindDates'

vi.mock('../core', () => ({ send: vi.fn(), report: vi.fn(), invalidate: vi.fn() }))

afterEach(() => {
  vi.useRealTimers()
  vi.resetAllMocks()
})

const page = { checked: 32, found: 2, next_id: 'page-two', remaining: 3 }

it('starts only on request and lets Stop cancel the next batch during the pause', async () => {
  vi.useFakeTimers()
  vi.mocked(send).mockResolvedValueOnce(page)
  render(<FindDates stats={{pending:35,unknown:35}} see={vi.fn()} />)
  expect(send).not.toHaveBeenCalled()
  await act(async () => {fireEvent.click(screen.getByText('Find dates'))})
  expect(send).toHaveBeenCalledWith('POST', '/kb/materials/publication-index', { limit: 32 })
  expect(screen.getByText('32 of 35 checked, 2 found')).toBeTruthy()
  await act(async () => {fireEvent.click(screen.getByText('Stop'))})
  await act(async () => {await vi.advanceTimersByTimeAsync(1000)})
  expect(send).toHaveBeenCalledTimes(1)
  expect(invalidate).toHaveBeenCalledWith('materials:explore:radar:')
  expect(invalidate).toHaveBeenCalledWith('materials:paper:')
  expect(invalidate).toHaveBeenCalledWith('materials:reader:')
  expect(screen.getByText('Find dates')).toBeTruthy()
})

it('shows completion while the updated shelf is loading without offering a second run', async () => {
  vi.useFakeTimers()
  vi.mocked(send).mockResolvedValueOnce(page).mockResolvedValueOnce({ checked: 3, found: 3, next_id: null, remaining: 0 })
  const see = vi.fn()
  const screenView = render(<FindDates stats={{pending:35,unknown:35}} see={see} />)
  await act(async () => {fireEvent.click(screen.getByText('Find dates'))})
  await act(async () => {await vi.advanceTimersByTimeAsync(499)})
  expect(send).toHaveBeenCalledTimes(1)
  await act(async () => {await vi.advanceTimersByTimeAsync(1)})
  expect(send).toHaveBeenLastCalledWith('POST', '/kb/materials/publication-index', { limit: 32, after_id: 'page-two' })
  expect(screen.queryByText('Find dates')).toBeNull()
  expect(screen.getByText('Found 5 dates')).toBeTruthy()
  screenView.rerender(<FindDates stats={{pending:0,unknown:30}} see={see} />)
  expect(screen.getByText('30 materials stay without one. Nothing more to do.')).toBeTruthy()
  fireEvent.click(screen.getByText('See them'))
  expect(see).toHaveBeenCalledTimes(1)
})
