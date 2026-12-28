import { afterAll, beforeEach, expect, it, vi } from 'vitest'
import type { BridgeRequest, JsonResponse } from '../types'

const request = vi.fn<(req: BridgeRequest) => Promise<JsonResponse<unknown>>>()
vi.stubGlobal('skaz', { request })
const { cachedGraph, loadGraph } = await import('./data')
afterAll(() => vi.unstubAllGlobals())

const graphTag = '"' + 'ac'.repeat(32) + '"'
const data = {
  ids: ['a', 'b', 'c'], titles: ['A', 'B', 'C'], kinds: ['concept', 'note', 'analysis'],
  folders: [['f'], ['x', 'f'], []], hubs: [false, true, false], edges: [[0, 1], [1, 0], [1, 2]],
  lines: 'cat', sources: [[1], [0, 1], []], materials: [{ id: 'm', title: 'Book', topic: null }, { id: 'k', title: 'Lecture', topic: 0 }],
  topics: [{ id: 't', name: 'Prices' }], folder_names: [{ id: 'f', name: 'Climate' }, { id: 'x', name: 'Cities' }],
}
const fresh = { ok: true, status: 200, graphTag, data } as const
const unchanged = { ok: true, status: 304, graphTag, data: null } as const
function changed(detail: string | null) {
  window.dispatchEvent(new CustomEvent('paper:library-changed', { detail }))
}

beforeEach(() => {
  request.mockReset()
  changed(null)
})

it('rebuilds the compact graph with distinct neighbour counts, hubs and shared folders', async () => {
  request.mockResolvedValueOnce(fresh)
  const graph = await loadGraph('library', 'f')
  expect(request).toHaveBeenCalledWith({ method: 'GET', path: '/kb/graph', query: { view: 'compact', folder_id: 'f' } })
  expect(graph.nodes).toEqual([
    { id: 'a', title: 'A', kind: 'concept', folder_ids: ['f'], hub: false, degree: 1, material_ids: ['k'] },
    { id: 'b', title: 'B', kind: 'note', folder_ids: ['x', 'f'], hub: true, degree: 2, material_ids: ['m', 'k'] },
    { id: 'c', title: 'C', kind: 'analysis', folder_ids: [], hub: false, degree: 1, material_ids: [] },
  ])
  expect(graph.edges).toMatchObject([
    { source: 'a', target: 'b', line: 'connection', kind: 'connection', cross_folder: false, page_id: null, block_id: null },
    { source: 'b', target: 'a', line: 'auto', kind: 'link', cross_folder: false },
    { source: 'b', target: 'c', line: 'text', kind: 'link', cross_folder: true },
  ])
  expect(graph.folders).toEqual([{ id: 'f', name: 'Climate' }, { id: 'x', name: 'Cities' }])
  expect(graph.materials).toEqual([{ id: 'm', name: 'Book', topic: null }, { id: 'k', name: 'Lecture', topic: 't' }])
  expect(graph.topics).toEqual([{ id: 't', name: 'Prices' }])
})

it('reuses only the matching 304 graph, sharing concurrent reads while keeping folder caches separate', async () => {
  request.mockResolvedValueOnce(fresh).mockResolvedValueOnce(fresh).mockResolvedValueOnce(unchanged)
  const [all, duplicate] = await Promise.all([loadGraph('lib'), loadGraph('lib')])
  expect(all).toBe(duplicate)
  expect(await loadGraph('lib', 'f')).not.toBe(all)
  expect(await loadGraph('lib')).toBe(all)
  expect(request).toHaveBeenCalledTimes(3)
  expect(request.mock.calls[1]?.[0].graphTag).toBeUndefined()
  expect(request.mock.calls[2]?.[0]).toEqual({ method: 'GET', path: '/kb/graph', query: { view: 'compact' }, graphTag })
})

it('can paint the current folder during revalidation without exposing another library', async () => {
  request.mockResolvedValueOnce(fresh).mockResolvedValueOnce(unchanged)
  const previous = await loadGraph('lib', 'f')
  const refresh = loadGraph('lib', 'f')
  expect(cachedGraph('lib', 'f')).toBe(previous)
  expect(cachedGraph('another', 'f')).toBeUndefined()
  expect(cachedGraph('lib')).toBeUndefined()
  expect(await refresh).toBe(previous)
  changed(null)
  expect(cachedGraph('lib', 'f')).toBeUndefined()
})

it('replaces a changed 10,000-page graph and revalidates only its new tag', async () => {
  const ids = Array.from({ length: 10_000 }, (_, index) => String(index))
  const large = {
    ids, titles: ids, kinds: ids.map(() => 'concept'), folders: ids.map(() => []), hubs: ids.map(() => false),
    edges: ids.flatMap((_, i) => [1, 2, 3].map(step => [i, (i + step) % ids.length])),
    lines: 'cta'.repeat(ids.length), sources: ids.map(() => []), materials: [], topics: [], folder_names: [],
  }
  const next = graphTag.replace('a', 'b')
  request.mockResolvedValueOnce({ ...fresh, data: large }).mockResolvedValueOnce({ ...fresh, graphTag: next })
    .mockResolvedValueOnce({ ...unchanged, graphTag: next })
  const first = await loadGraph('lib')
  expect(first.nodes).toHaveLength(10_000)
  expect(first.edges).toHaveLength(30_000)
  expect(first.nodes.at(-1)?.degree).toBe(6)
  expect(first.edges.at(-1)).toMatchObject({ source: '9999', target: '2', line: 'auto', cross_folder: true })
  const updated = await loadGraph('lib')
  expect(updated.nodes).toHaveLength(3)
  expect(await loadGraph('lib')).toBe(updated)
  expect(request.mock.calls.map(([req]) => req.graphTag)).toEqual([undefined, graphTag, next])
})

it('drops cached validators on switch and disconnect, even when the previous ID returns', async () => {
  request.mockResolvedValue(fresh)
  await loadGraph('first')
  await loadGraph('second')
  await loadGraph('first')
  changed(null)
  await loadGraph('first')
  expect(request.mock.calls.map(([req]) => req.graphTag)).toEqual([undefined, undefined, undefined, undefined])
})

it('does not accept a late response after a library switch or cancel a valid new read', async () => {
  let complete!: (value: JsonResponse<unknown>) => void
  request.mockReturnValueOnce(new Promise(resolve => { complete = resolve })).mockResolvedValueOnce(fresh)
  const late = loadGraph('first')
  const current = loadGraph('second')
  changed('second')
  complete(fresh)
  await expect(late).rejects.toThrow(/library changed/i)
  await expect(current).resolves.toMatchObject({ nodes: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] })
})

it('rejects a missing or mismatched validator and never treats malformed data as an empty graph', async () => {
  request.mockResolvedValueOnce(unchanged).mockResolvedValueOnce(fresh)
    .mockResolvedValueOnce({ ...unchanged, graphTag: graphTag.replace('a', 'b') })
    .mockResolvedValueOnce({ ...fresh, data: { ...data, titles: [] } })
    .mockResolvedValueOnce({ ...fresh, data: { ...data, edges: [[0, 3]] } })
    .mockResolvedValueOnce({ ok: false, status: 503, detail: 'Library unavailable' })
  await expect(loadGraph('lib')).rejects.toThrow()
  await loadGraph('lib')
  await expect(loadGraph('lib')).rejects.toThrow()
  await expect(loadGraph('lib')).rejects.toThrow()
  await expect(loadGraph('lib')).rejects.toThrow()
  await expect(loadGraph('lib')).rejects.toThrow('Library unavailable')
})

it.each([
  ['a line without a kind', { lines: 'ca' }], ['an unknown kind', { lines: 'caz' }], ['no kinds at all', { lines: undefined }],
  ['a page without its materials', { sources: [[1], [0]] }], ['a material that was not sent', { sources: [[2], [], []] }],
  ['a topic that was not sent', { materials: [{ id: 'm', title: 'Book', topic: 4 }, { id: 'k', title: 'Lecture', topic: null }] }],
  ['no folder names', { folder_names: undefined }],
])('does not draw a graph from an answer with %s', async (_, damage) => {
  request.mockResolvedValueOnce({ ...fresh, data: { ...data, ...damage } })
  await expect(loadGraph('lib')).rejects.toThrow()
})
