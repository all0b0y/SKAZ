import { createHash } from 'node:crypto'
import type { ElectronApplication, Page } from 'playwright'
import { CHANNELS } from '../../electron/channels'
import type { BridgeRequest, KbGraph, KbGraphNode, KbLibrary, KbPage } from '../src/types'

export type GraphSample = {
  nodes: Array<KbGraphNode>
  edges: Array<[number, number]>
  summary?: string
  /** Kind of each edge, as the server sends it. Without it every edge is a link in the text. */
  lines?: string
  materials?: Array<{ id: string; title: string; topic: number | null }>
  topics?: Array<{ id: string; name: string }>
  /** Numbers of the materials of each page. */
  sources?: Array<Array<number>>
}

declare global {
  var paperGraphCalls: Array<Pick<BridgeRequest, 'query' | 'graphTag'>>
}

// The disposable profile already has a library. Supply just the graph and its
// wiki pages, exercising the renderer, worker, IndexedDB and navigation as usual.
export async function showGraph(app: ElectronApplication, page: Page, sample: GraphSample) {
  const libraryId = await page.evaluate(async () => {
    const reply = await window.skaz.request<KbLibrary>({ method: 'GET', path: '/kb/library' })
    if (!reply.ok || !reply.data.library_id) {throw new Error('No test library')}
    return reply.data.library_id
  })
  const digest = createHash('sha256').update(JSON.stringify(sample))
  const tag = '"' + digest.copy().digest('hex') + '"'
  const folderTag = '"' + digest.update('f1').digest('hex') + '"'
  await app.evaluate(({ ipcMain }, { channel, libraryId, sample, tag, folderTag }) => {
    ipcMain.removeHandler(channel)
    globalThis.paperGraphCalls = []
    const success = { ok: true, status: 200 }
    const ok = (data: unknown) => ({ ...success, data })
    const missing = { ok: false, status: 404, detail: 'Outside the graph fixture' }
    const { nodes, edges, summary, lines = 't'.repeat(edges.length), materials = [], topics = [], sources = [] } = sample
    const folder = { id: 'f1', name: 'Seminar', material_count: 1, system: false, created_at: '2026-01-05' }
    ipcMain.handle(channel, (_event, input: BridgeRequest) => {
      if (input.method !== 'GET') {return missing}
      const { path, query, graphTag } = input
      if (path === '/kb/library') {return ok({ state: 'ready', library_id: libraryId })}
      if (path === '/kb/folders') {return ok([folder])}
      if (path === '/kb/wiki/paper/context') {
        return ok({ by: 'agent', disputed: [], fixes: [], chats: [], sources: [] })
      }
      if (path === '/kb/wiki/paper') {return ok([])}
      if (path.startsWith('/kb/wiki/pages/')) {
        const node = nodes.find(n => n.id === decodeURIComponent(path.split('/').at(-1) ?? ''))
        if (!node) {return missing}
        return ok({
          id: node.id, title: node.title, kind: node.kind, folders: node.folder_ids, original: null, aliases: [],
          folder_names: [], sources: [], language: 'en', related: [], mentioned_in: [], updated_at: null,
          is_analysis_source_forbidden: false, blocks: [{ id: 'definition', kind: 'explanation', owner: 'agent',
            marked: false, section: null, text: summary ?? 'Definition of ' + node.title, hash: '', citations: [] }],
        } satisfies KbPage)
      }
      if (path !== '/kb/graph') {return missing}
      globalThis.paperGraphCalls.push({ query, graphTag })
      if (query?.view === 'compact') {
        const folderId = query.folder_id
        const current = folderId ? folderTag : tag
        if (graphTag === current) {return { ok: true, status: 304, data: null, graphTag }}
        const selected = nodes.filter(n => !folderId || n.folder_ids.includes(String(folderId)))
        const index = new Map(selected.map((n, i) => [n.id, i]))
        const links: Array<[number, number]> = []
        let kinds = ''
        for (const [i, [a, b]] of edges.entries()) {
          const from = index.get(nodes[a]?.id ?? '')
          const to = index.get(nodes[b]?.id ?? '')
          if (from !== undefined && to !== undefined) {links.push([from, to]); kinds += lines[i] ?? 't'}
        }
        return { ...ok({
          ids: selected.map(n => n.id), titles: selected.map(n => n.title), kinds: selected.map(n => n.kind),
          folders: selected.map(n => n.folder_ids), hubs: selected.map(n => n.hub), edges: links,
          lines: kinds, sources: selected.map(n => sources[nodes.indexOf(n)] ?? []), materials, topics,
          folder_names: selected.some(n => n.folder_ids.length) ? [{ id: folder.id, name: folder.name }] : [],
        }), graphTag: current }
      }
      const root = nodes.findIndex(n => n.id === query?.page_id)
      if (root < 0) {return missing}
      const near = new Set([root])
      const graph: KbGraph = { nodes: [], edges: [] }
      for (const [a, b] of edges) {
        if (a !== root && b !== root) {continue}
        const source = nodes[a]?.id
        const target = nodes[b]?.id
        if (source && target) {
          near.add(a)
          near.add(b)
          graph.edges.push({ source, target, kind: 'link', cross_folder: false, page_id: source, block_id: null })
        }
      }
      graph.nodes = nodes.flatMap((node, i) => near.has(i)
        ? [{ ...node, degree: i === root ? near.size - 1 : 1 }] : [])
      return ok(graph)
    })
  }, { channel: CHANNELS.request, libraryId, sample, tag, folderTag })
  await page.locator('[data-rail=graph]').click()
  return libraryId
}

// Observe the stored result of onRest. Opening an absent database here would
// race the application's schema upgrade, so wait for the store to exist.
export async function savedPlaces(page: Page, libraryId: string, folderId = '') {
  return page.evaluate(async key => {
    const name = 'skaz-graph'
    if (!(await indexedDB.databases()).some(db => db.name === name)) {return 0}
    return new Promise<number>((resolve, reject) => {
      const request = indexedDB.open(name)
      request.onerror = () => reject(request.error)
      request.onsuccess = () => {
        const db = request.result
        const read = db.transaction('places').objectStore('places').get(key)
        read.onerror = () => reject(read.error)
        read.onsuccess = () => {
          const places: unknown = read.result
          resolve(places && typeof places === 'object' && 'size' in places && typeof places.size === 'number'
            ? places.size : 0)
        }
        db.close()
      }
    })
  }, [libraryId, folderId])
}
