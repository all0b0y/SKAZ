import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeAll, expect, it, vi } from 'vitest'
import { get, report } from '../core'
import { dropDraft } from './drafts'
import Composer from './index'

interface Route { p: Record<string, string> }
const route = vi.hoisted((): Route => ({ p: {} }))
vi.mock('../core', () => ({
  useRoute: () => route, useData: () => ({ data: 'same' }), useLook: () => ({}), Icon: () => null,
  openReader: vi.fn(), report: vi.fn(), toast: vi.fn(), get: vi.fn(), mark: vi.fn(), go: vi.fn(),
}))
vi.mock('./Focus', () => ({ useFocus: () => ({ ready: true, focus: { mode: 'library' }, sources: [] }) }))
vi.mock('./Picker', () => ({
  usePicker: () => ({ ready: true, enabled: true, providerId: 'codex', models: { data: [] } }), ChoiceLabel: () => null, Auth: () => null,
}))
vi.mock('./Usage', () => ({ Usage: () => null }))
vi.mock('./Animals', () => ({ Animals: () => null }))
beforeAll(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  vi.stubGlobal('skazPaper', { warmup: async () => undefined })
})
afterEach(() => { cleanup(); void dropDraft('new'); vi.clearAllMocks() })

const field = () => screen.getByLabelText<HTMLTextAreaElement>('Message')
const show = (p: Record<string, string>) => { route.p = p; render(<Composer home busy={false} onSend={vi.fn()} onStop={vi.fn()} />) }

it('starts a message about several wiki pages in the order they were chosen', async () => {
  vi.mocked(get).mockResolvedValue([{ id: 'pg-2', title: 'Seminar', kind: 'note' }, { id: 'pg-1', title: 'Volt', kind: 'concept' }])
  show({ p: 'pg-1,pg-2,pg-gone' })
  await waitFor(() => expect(field().value).toBe('@Volt @Seminar '))
  expect(vi.mocked(get).mock.calls).toEqual([['/kb/wiki/catalog', { ids: 'pg-1,pg-2,pg-gone' }]])
  expect(vi.mocked(report)).not.toHaveBeenCalled()
})

it('uses the given title of one page and says when none of the pages is left', async () => {
  show({ p: 'pg-1', title: 'Volt' })
  await waitFor(() => expect(field().value).toBe('@Volt '))
  expect(vi.mocked(get)).not.toHaveBeenCalled()
  cleanup(); await dropDraft('new')
  vi.mocked(get).mockResolvedValue([])
  show({ p: 'pg-gone' })
  await waitFor(() => expect(vi.mocked(report)).toHaveBeenCalledOnce())
  expect(field().value).toBe('')
})
