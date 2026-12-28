import { act, render, renderHook, screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { useChangeNotice } from '../chats/undo'
import { toast } from '../core'
import { api } from '../shared/network'
import type { BbProductInteraction } from '../types'
import Graph from './index'

vi.hoisted(() => { vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} })) })
vi.mock('../core', async () => ({
  ...await vi.importActual<object>('../core'), Icon: () => null, toast: vi.fn(), invalidate: vi.fn(), useLook: () => ({}), useRoute: () => ({ p: {} }),
  useData: () => ({ data: { library_id: 'library' } }), Titlebar: () => null, Side: () => null,
}))
vi.mock('../shared/network', () => ({ api: { request: vi.fn() } }))
vi.mock('../chats/model', () => ({ capability: async () => ({ kind: 'ok' }) }))
vi.mock('./FolderPicker', () => ({ FolderPicker: () => null }))
vi.mock('./places', () => ({ loadPlaces: async () => new Map() }))
vi.mock('./graphView', () => ({ graphView: () => ({ dispose: vi.fn() }) }))
vi.mock('./islandView', () => ({ islandView: () => ({ camera: { x: 0, y: 0, k: 1 }, order: [], select: vi.fn(), repaint: vi.fn(), dispose: vi.fn() }) }))

it('refreshes the open graph when the chat’s Undo toast is clicked after navigation', async () => {
  const item: BbProductInteraction = {
    id: 'page-change', kind: 'wiki_edit', status: 'allowed', effect: 'applied',
    title: 'Seminar', detail: null, undoable: true, decisions: [],
  }
  const initialProps: Array<BbProductInteraction> = []
  const notice = renderHook((items: Array<BbProductInteraction>) => useChangeNotice('chat', items), { initialProps })
  notice.rerender([item])
  notice.unmount()
  const data = {
    ids: ['a', 'b', 'c'], titles: ['A', 'B', 'C'], kinds: ['concept', 'note', 'analysis'],
    folders: [[], [], []], hubs: [false, false, false], edges: [[0, 1], [2, 1]],
    lines: 'tc', sources: [[], [], []], materials: [], topics: [], folder_names: [],
  }
  vi.mocked(api.request).mockResolvedValueOnce({ ok: true, status: 200, data: { ...data, edges: [], lines: '' } })
    .mockResolvedValueOnce({ ok: true, status: 200, data })
  render(<Graph />)
  await screen.findByLabelText(/Graph of 3 pages and 0 links/)
  await act(async () => { await vi.mocked(toast).mock.calls[0]?.[2]?.onClick() })
  expect(await screen.findByLabelText(/Graph of 3 pages and 2 links/)).toBeTruthy()
})
