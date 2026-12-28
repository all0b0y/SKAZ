import { mark } from '../shared/metrics'
import { api, RequestError } from '../shared/network'
import type { KbCompactGraph, KbGraphEdge, KbGraphNode } from '../types'

export type LineKind = 'connection' | 'text' | 'auto'
export interface Named { id: string; name: string }
export interface GraphMaterial extends Named { topic: string | null }
export type SheetNode = KbGraphNode & { material_ids: Array<string> }
export type SheetEdge = KbGraphEdge & { line: LineKind }
export interface SheetGraph {
  nodes: Array<SheetNode>
  edges: Array<SheetEdge>
  folders: Array<Named>
  materials: Array<GraphMaterial>
  topics: Array<Named>
}

type Folder = string | undefined
type Library = {
  id: string
  graphs: Map<Folder, { tag: string; graph: SheetGraph }>
  pending: Map<Folder, Promise<SheetGraph>>
}

// Keep only a few decoded views. Graphs and validators never enter storage.
const MAX_VIEWS = 4
let library: Library | undefined
window.addEventListener('paper:library-changed', event => {
  if (!('detail' in event) || event.detail !== library?.id) {library = undefined}
})

// A read started before an edit cannot satisfy a refresh after that edit.
window.addEventListener('paper:wiki-changed', () => {library = undefined})

const kinds = new Set<KbGraphNode['kind']>(['concept', 'note', 'analysis', 'folder'])
const invalid = () => new Error('The graph data could not be read.')

function names(rows: Array<Named>) {
  if (!Array.isArray(rows) || rows.some(row => !row || typeof row.id !== 'string' || !row.id ||
    typeof row.name !== 'string') || new Set(rows.map(row => row.id)).size !== rows.length) {throw invalid()}
  return rows
}

function idAt(rows: Array<Named>, index: number) {
  const item = rows[index]
  if (!Number.isInteger(index) || !item) {throw invalid()}
  return item.id
}

const letters = new Map<string, LineKind>([['c', 'connection'], ['t', 'text'], ['a', 'auto']])

function expand(data: KbCompactGraph): SheetGraph {
  const { ids, titles, folders, hubs, sources, lines } = data
  if (!Array.isArray(ids) || !Array.isArray(data.edges) || new Set(ids).size !== ids.length ||
    !Array.isArray(data.materials) || typeof lines !== 'string' || lines.length !== data.edges.length ||
    [titles, folders, hubs, data.kinds, sources].some(column => !Array.isArray(column) || column.length !== ids.length)) {
    throw invalid()
  }
  const topics = names(data.topics)
  const materials = data.materials.map<GraphMaterial>(({ id, title, topic }) =>
    ({ id, name: title, topic: topic === null ? null : idAt(topics, topic) }))
  names(materials)
  const nodes = ids.map<SheetNode>((id, i) => {
    const title = titles[i], kind = data.kinds[i], folderIds = folders[i], hub = hubs[i]
    const own = sources[i]
    if (!Array.isArray(own) || typeof id !== 'string' || !id || typeof title !== 'string' || !kind || !kinds.has(kind) ||
      !Array.isArray(folderIds) || folderIds.some(folder => typeof folder !== 'string') || typeof hub !== 'boolean') {
      throw invalid()
    }
    return { id, title, kind, folder_ids: folderIds, material_ids: own.map(index => idAt(materials, index)), hub, degree: 0 }
  })
  // Like GraphIndex, count each neighbour once even when both pages link
  // to one another. Keep all kinds so the sheet can filter them locally.
  const pairs = new Set<number>()
  const edges = data.edges.map<SheetEdge>((pair, i) => {
    const line = letters.get(lines.charAt(i))
    if (!line || !Array.isArray(pair) || pair.length !== 2) {throw invalid()}
    const [a, b] = pair
    if (a === undefined || b === undefined || !Number.isInteger(a) || !Number.isInteger(b)) {throw invalid()}
    const source = nodes[a], target = nodes[b]
    if (!source || !target) {throw invalid()}
    const key = Math.min(a, b) * nodes.length + Math.max(a, b)
    if (!pairs.has(key)) {
      pairs.add(key)
      source.degree++
      if (source !== target) {target.degree++}
    }
    const cross = !source.folder_ids.some(folder => target.folder_ids.includes(folder))
    return { source: source.id, target: target.id, line, kind: line === 'connection' ? line : 'link',
      cross_folder: cross, page_id: null, block_id: null }
  })
  return { nodes, edges, folders: names(data.folder_names), materials, topics }
}

async function read(scope: Library, folder: Folder): Promise<SheetGraph> {
  const cached = scope.graphs.get(folder)
  const start = performance.now()
  const result = await api.request<KbCompactGraph | null>({
    method: 'GET', path: '/kb/graph', query: { view: 'compact', folder_id: folder },
    ...(cached && { graphTag: cached.tag }),
  })
  mark('read', performance.now() - start)
  if (scope !== library) {throw new Error('The library changed while loading the graph.')}
  if (!result.ok) {throw new RequestError(result.detail, result.status, result.code, result.errorData)}
  let graph: SheetGraph
  if (result.status === 304) {
    if (!cached || result.graphTag !== cached.tag) {throw invalid()}
    graph = cached.graph
  } else {
    if (result.status !== 200 || !result.data) {throw invalid()}
    graph = expand(result.data)
  }
  scope.graphs.delete(folder)
  if (result.graphTag) {
    scope.graphs.set(folder, { tag: result.graphTag, graph })
    if (scope.graphs.size > MAX_VIEWS) {scope.graphs.delete(scope.graphs.keys().next().value)}
  }
  return graph
}

export function cachedGraph(libraryId: string, folderId?: string): SheetGraph | undefined {
  return library?.id === libraryId ? library.graphs.get(folderId)?.graph : undefined
}

export async function loadGraph(libraryId: string, folderId?: string): Promise<SheetGraph> {
  if (!libraryId) {throw new Error('Open a library to see its graph.')}
  if (library?.id !== libraryId) {library = { id: libraryId, graphs: new Map(), pending: new Map() }}
  const scope = library
  const pending = scope.pending.get(folderId)
  if (pending) {return pending}
  const request = read(scope, folderId)
  scope.pending.set(folderId, request)
  try {return await request}
  finally {scope.pending.delete(folderId)}
}
