import type { LineKind, SheetEdge, SheetGraph } from './data'

export type Lines = Record<LineKind, boolean>
export const DEFAULT_LINES: Lines = { connection: true, text: true, auto: false }
const strength: Record<LineKind, number> = { connection: 3, text: 2, auto: 1 }

export interface Island { id: string; name: string; pages: Array<string> }
export interface Between { page: string; islands: Array<string> }
export interface Bundle { a: string; b: string; count: number }
export interface Scene {
  islands: Array<Island>
  between: Array<Between>
  bundles: Array<Bundle>
}

function pair(a: number, b: number, size: number) {
  return Math.min(a, b) * size + Math.max(a, b)
}

export function visible(graph: SheetGraph, show: Lines): SheetGraph {
  const nodes = graph.nodes.filter(node => node.kind !== 'folder').map(node => ({ ...node, degree: 0 }))
  const index = new Map(nodes.map((node, i) => [node.id, i]))
  const best = new Map<number, SheetEdge>()
  for (const edge of graph.edges) {
    if (!show[edge.line]) {continue}
    const a = index.get(edge.source), b = index.get(edge.target)
    if (a === undefined || b === undefined || a === b) {continue}
    const key = pair(a, b, nodes.length)
    const old = best.get(key)
    if (!old || strength[edge.line] > strength[old.line]) {best.set(key, edge)}
    if (!old) {
      const from = nodes[a], to = nodes[b]
      if (from && to) {from.degree++; to.degree++}
    }
  }
  return { ...graph, nodes, edges: [...best.values()] }
}

function connections(graph: SheetGraph, islands: Array<Island>, groups: Map<string, Array<string>>) {
  const order = new Map(islands.map(({ id }, i) => [id, i]))
  const pages = new Map(graph.nodes.map(({ id }, i) => [id, i]))
  const seen = new Set<number>()
  const counts = new Map<number, Bundle>()
  for (const { source, target, line } of graph.edges) {
    if (line !== 'connection') {continue}
    const from = pages.get(source), to = pages.get(target)
    if (from === undefined || to === undefined) {continue}
    const key = pair(from, to, pages.size)
    if (seen.has(key)) {continue}
    seen.add(key)
    const left = groups.get(source), right = groups.get(target)
    if (!left || !right || left.some(id => right.includes(id))) {continue}
    for (const one of left) {
      for (const two of right) {
        const i = order.get(one), j = order.get(two)
        if (i === undefined || j === undefined) {continue}
        const at = pair(i, j, order.size)
        const old = counts.get(at)
        if (old) {old.count++}
        else {counts.set(at, { a: i < j ? one : two, b: i < j ? two : one, count: 1 })}
      }
    }
  }
  return [...counts].sort(([i, a], [j, b]) => b.count - a.count || i - j).map(([, bundle]) => bundle)
}

/** Folders stand apart from each other, and a page of two folders stands between them. */
export function sceneOf(graph: SheetGraph): Scene {
  const names = new Map(graph.folders.map(({ id, name }) => [id, name]))
  names.set('', 'No folder')
  const groups = new Map(graph.nodes.map(({ id, folder_ids }) => [id, folder_ids.length ? [...new Set(folder_ids)] : ['']]))
  const occupied = new Map<string, Island>()
  const between: Array<Between> = []
  function put(page: string, id: string) {
    const island = occupied.get(id)
    if (island) {island.pages.push(page)}
    else {occupied.set(id, { id, name: names.get(id) ?? id, pages: [page] })}
  }
  for (const [page, ids] of groups) {
    if (ids.length === 1) {put(page, ids[0] ?? '')}
  }
  for (const [page, ids] of groups) {
    if (ids.length === 1) {continue}
    const empty = ids.find(id => !occupied.has(id))
    if (empty !== undefined) {put(page, empty)}
    else {between.push({ page, islands: ids })}
  }
  const islands = [...occupied.values()].sort((a, b) => Number(!a.id) - Number(!b.id) ||
    b.pages.length - a.pages.length || a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
  return { islands, between, bundles: connections(graph, islands, groups) }
}
