import type { Atlas } from './atlas'
import { boundsOf, centre, distance, Grid, inside, outlineOf, overlap } from './geometry'
import type { Point } from './geometry'
import { ISLAND_GAP, pack, PAGE_GAP } from './packing'

export { ISLAND_GAP, PAGE_GAP }
export type { Point }
export interface Circle extends Point { r: number }
/** Where everything stands: pages, the circle of each group and the outline of each folder. */
export interface Ground {
  places: Map<string, Point>
  circles: Map<string, Circle>
  outlines: Map<string, Array<Point>>
}
interface Options { aspect: number; prior?: ReadonlyMap<string, Point> }

// Numeric indices are local to this request. No document or library identifiers leave the renderer.
export interface LayoutInput {
  aspect: number
  size: number
  /** Pages of each group of each folder. */
  areas: Array<Array<Array<number>>>
  shared: Array<{ page: number; areas: Array<number> }>
  edges: Array<[number, number]>
  ties: Array<[number, number, number]>
  prior: Map<number, Point>
}
export type Spots = Map<number, Point>

const OUTLINE = 64
/** From the last page of a group to its circle, less where a neighbour stands closer. */
const RIM = 28, THIN = 10

function indices(ids: Iterable<string>) {
  const index = new Map([...ids].map((id, i) => [id, i]))
  return (id: string) => {
    const i = index.get(id)
    if (i === undefined) {throw new Error('Unknown graph item')}
    return i
  }
}

export function layoutInput({ graph, areas, between, ties }: Atlas, { aspect, prior: saved }: Options): LayoutInput {
  const page = indices(graph.nodes.map(node => node.id)), area = indices(areas.map(item => item.id))
  const prior: Spots = new Map()
  for (const [i, { id }] of graph.nodes.entries()) {
    const p = saved?.get(id)
    // Values too large for a grid index to advance by one cell are as useless as NaN.
    if (p && Math.abs(p.x) < Number.MAX_SAFE_INTEGER && Math.abs(p.y) < Number.MAX_SAFE_INTEGER) {prior.set(i, { x: p.x, y: p.y })}
  }
  return {
    aspect, size: graph.nodes.length, prior,
    areas: areas.map(item => item.groups.map(group => group.pages.map(page))),
    shared: between.map(item => ({ page: page(item.page), areas: item.islands.map(area) })),
    edges: graph.edges.map(edge => [page(edge.source), page(edge.target)]),
    ties: ties.map(({ a, b, count }) => [area(a), area(b), count]),
  }
}

/** The circle around points: the middle of them and the farthest one. */
function round(points: ReadonlyArray<Point>): Circle {
  const mid = centre(points)
  return { ...mid, r: points.reduce((r, p) => Math.max(r, distance(p, mid)), 0) }
}

function apart(circles: Array<Circle>) {
  const sorted = [...circles].sort((a, b) => a.x - a.r - b.x + b.r)
  return sorted.every((a, i) => {
    for (let j = i + 1; j < sorted.length; j++) {
      const b = sorted[j]
      if (!b || b.x - b.r > a.x + a.r + THIN * 2) {return true}
      if (distance(a, b) < a.r + b.r + THIN * 2) {return false}
    }
    return true
  })
}

/** The saved places, when each page has one and together they still keep the rules of the map. */
export function restore({ size, areas, shared, prior }: LayoutInput): Spots | undefined {
  if (prior.size !== size) {return}
  const home = new Map<number, number>()
  areas.forEach((groups, i) => {for (const pages of groups) {for (const page of pages) {home.set(page, i)}}})
  const grid = new Grid<Point & { area?: number }>(ISLAND_GAP)
  for (const [page, point] of prior) {
    const area = home.get(page)
    if (grid.some(point, ISLAND_GAP, other =>
      distance(point, other) < (area === undefined || other.area === undefined || area === other.area ? PAGE_GAP : ISLAND_GAP) - 1e-6)) {return}
    grid.add({ ...point, area })
  }
  const points = (pages: Array<number>) => pages.flatMap(page => prior.get(page) ?? [])
  if (!areas.every(groups => apart(groups.map(pages => round(points(pages)))))) {return}
  const outlines = areas.map(groups => outlineOf(points(groups.flat()), OUTLINE)).map(hull => ({ ...boundsOf(hull), hull }))
  const standing = shared.flatMap(item => prior.get(item.page) ?? [])
  for (const [i, a] of outlines.entries()) {
    if (standing.some(p => p.x >= a.left && p.x <= a.right && inside(a.hull, p))) {return}
    if (outlines.slice(i + 1).some(b => a.left <= b.right && b.left <= a.right && a.top <= b.bottom && b.top <= a.bottom && overlap(a.hull, b.hull))) {return}
  }
  for (const item of shared) {
    const p = prior.get(item.page), [a, b] = item.areas.map(i => centre(points(areas[i]?.flat() ?? [])))
    if (!p || !a || !b || item.areas.length !== 2) {continue}
    const along = (p.x - a.x) * (b.x - a.x) + (p.y - a.y) * (b.y - a.y)
    if (along < 0 || along > distance(a, b) ** 2) {return}
  }
  return prior
}

export function layout(input: LayoutInput): Spots {
  return restore(input) ?? pack(input)
}

function circlesOf(groups: ReadonlyArray<{ id: string; points: Array<Point> }>) {
  const circles = groups.map(({ id, points }) => ({ ...round(points), id }))
  return circles.map(({ id, x, y, r }) => {
    const rim = circles.reduce((least, other) => other.id === id ? least : Math.min(least, (Math.hypot(other.x - x, other.y - y) - other.r - r) / 2), RIM)
    return [id, { x, y, r: r + rim }] as const
  })
}

/** Circles and outlines follow from the places, so only the places are sent and saved. */
export function groundOf({ graph, areas }: Atlas, spots: Spots): Ground {
  const places = new Map(graph.nodes.map(({ id }, i) => {
    const point = spots.get(i)
    if (!point) {throw new Error('Missing page position')}
    return [id, point]
  }))
  const points = (pages: Array<string>) => pages.flatMap(page => places.get(page) ?? [])
  return {
    places,
    circles: new Map(areas.flatMap(area => circlesOf(area.groups.map(({ id, pages }) => ({ id, points: points(pages) }))))),
    outlines: new Map(areas.map(area => [area.id, outlineOf(points(area.groups.flatMap(group => group.pages)), OUTLINE)])),
  }
}

export function arrange(atlas: Atlas, options: Options): Ground {
  return groundOf(atlas, layout(layoutInput(atlas, options)))
}
