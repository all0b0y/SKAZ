import { act, fireEvent } from '@testing-library/react'
import { expect, it } from 'vitest'
import { bridge, shell, sleep } from './harness'
import Catalog from '../chats/catalog'
import { invalidate } from '../shared/network'

type Seen = (entries: Array<{ isIntersecting: boolean }>) => void
const seen: Array<Seen> = []
Object.assign(window, { IntersectionObserver: class { constructor(cb: Seen) { seen.push(cb) } observe() {} disconnect() {} } })
const rows = Array.from({ length: 100 }, (_, i) => ({ id: 'c' + i, title: 'Чат ' + i, updated_at: new Date(Date.UTC(2026, 11, 27) - i * 60_000).toISOString(), created_at: '', state: 'idle', engine: 'codex' }))
const real = bridge.bbChat
bridge.bbChat = async r => r.op === 'list'
  ? { kind: 'list', chats: rows.slice(r.offset, r.offset + r.limit), boundChatIds: [], total: rows.length } : real(r)

const n = () => document.querySelectorAll('.sd-row').length
it('LIST: обновление каталога не сбрасывает пролистанную историю', async () => {
  const view = shell()
  view.rerender(<Catalog routeId=""/>)
  await sleep(200)
  fireEvent.click(document.querySelector('[aria-label="All chats"]')!)
  await sleep(100)
  for (let i = 0; i < 2; i++) {
    const s = seen.at(-1)!
    await act(async () => { s([{ isIntersecting: true }]) })
    await sleep(100)
  }
  const before = n()
  act(() => invalidate('chats:catalog'))
  await sleep(200)
  expect(n()).toBe(before)
})
