import { act, renderHook } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { invalidate, publishData, refreshCached, useIncrementalData } from './network'

it('warms only a retained response in the background and shares a pending read on return', async () => {
  const key = 'chats:thread:background'
  let complete!: (value:string) => void
  const warm = vi.fn(() => new Promise<string>(resolve => {complete=resolve}))
  const read = vi.fn(async () => 'running')
  const open = () => renderHook(() => useIncrementalData(key,read))
  const original = open()
  await act(async () => {})
  expect(original.result.current.data).toBe('running')
  refreshCached(key+'unknown',warm)
  original.unmount()
  await act(async () => {refreshCached(key,warm)})
  const back = open()
  expect(back.result.current.data).toBeUndefined()
  expect(warm).toHaveBeenCalledTimes(1)
  await act(async () => complete('done'))
  expect(back.result.current.data).toBe('done')
  expect(read).toHaveBeenCalledTimes(1)
  back.unmount()
  await act(async () => {refreshCached(key,warm)})
  publishData(key,'newer')
  await act(async () => complete('old'))
  expect(open().result.current.data).toBe('newer')
})

it('reconciles a completion received while returning to a pending background snapshot', async () => {
  const key = 'chats:thread:handover'
  const read = vi.fn(async () => 'done').mockResolvedValueOnce('running')
  const open = () => renderHook(() => useIncrementalData(key,read))
  const original = open()
  await act(async () => {})
  original.unmount()
  let settle!: (value:string) => void
  const warm = vi.fn(() => new Promise<string>(resolve => {settle = resolve}))
  await act(async () => {refreshCached(key,warm)})
  const back = open()
  await act(async () => {
    refreshCached(key,warm)
    refreshCached(key,warm)
    settle('running')
  })
  expect(warm).toHaveBeenCalledTimes(1)
  expect(read).toHaveBeenCalledTimes(2)
  expect(back.result.current.data).toBe('done')
})

it('retains the verified catalog on Escape during a refresh and reloads when reopened after expiry', async () => {
  vi.useFakeTimers()
  try {
    const key = 'agents:models:review'
    const read = vi.fn((prior?: number) => new Promise<number>(resolve => {
      setTimeout(() => resolve((prior ?? 0) + 1), 300)
    }))
    const {result, rerender} = renderHook((open: boolean) => useIncrementalData(key, read, !open), {initialProps: true})
    await act(async () => {await vi.advanceTimersByTimeAsync(300)})
    expect(result.current.data).toBe(1)
    await act(async () => {invalidate(key); await vi.advanceTimersByTimeAsync(30)})
    rerender(false)
    expect(result.current).toMatchObject({data: 1, loading: false})
    await act(async () => {await vi.advanceTimersByTimeAsync(300)})
    expect(read).toHaveBeenCalledTimes(2)
    expect(result.current.data).toBe(2)
    await act(async () => {await vi.advanceTimersByTimeAsync(31_000)})
    rerender(true)
    await act(async () => {await vi.advanceTimersByTimeAsync(300)})
    expect(read).toHaveBeenCalledTimes(3)
    expect(result.current.data).toBe(3)
  } finally {vi.useRealTimers()}
})

it('publishes intermediate snapshots under sustained watch traffic and protects a later write', async () => {
  vi.useFakeTimers()
  try {
    const key = 'chats:thread:frequent'
    const read = vi.fn((prev?: number) => new Promise<number>(resolve => {
      setTimeout(() => resolve((prev ?? 0) + 1), 700)
    }))
    const {result} = renderHook(() => useIncrementalData(key, read))
    await act(async () => {await vi.advanceTimersByTimeAsync(700)})
    for (let i=0; i<10; i++) {
      await act(async () => {invalidate(key,'watch'); await vi.advanceTimersByTimeAsync(500)})
    }
    expect(result.current.data).toBeGreaterThan(5)
    expect(read.mock.calls.length).toBeLessThan(11)
    await act(async () => {publishData(key,100); await vi.advanceTimersByTimeAsync(1500)})
    expect(result.current.data).toBe(100)
  } finally {vi.useRealTimers()}
})
