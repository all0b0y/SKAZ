import { boundsOf, centre, distance, Grid, inside, outlineOf, overlap } from './geometry'
import type { Point } from './geometry'
import { ISLAND_GAP, pack, PAGE_GAP } from './packing'
import type { Scene } from './scene'

export { ISLAND_GAP, PAGE_GAP }
export type { Point }
export interface Arrangement {
  places: Map<string, Point>
  outlines: Map<string, Array<Point>>
}
interface Options { aspect: number; prior?: ReadonlyMap<string, Point> }

// Numeric indices are local to this request. No document or library identifiers leave the renderer.
export interface LayoutInput {
  aspect: number
  size: number
  groups: Array<Array<number>>
  shared: Array<{ page: number; groups: Array<number> }>
  edges: Array<[number, number]>
  bundles: Array<[number, number, number]>
  prior: Map<number, Point>
}
export interface LayoutResult {
  places: Map<number, Point>
  outlines: Array<Array<Point>>
}

function indices(items: ReadonlyArray<{ id: string }>) {
  const index = new Map(items.map(({ id }, i) => [id, i]))
  return (id: string) => {
    const i = index.get(id)
    if (i === undefined) {throw new Error('Unknown graph item')}
    return i
  }
}

export function layoutInput(scene: Scene, options: Options): LayoutInput {
  const { nodes, edges } = scene.graph
  const page = indices(nodes), island = indices(scene.islands)
  const prior = new Map<number, Point>()
  nodes.forEach(({ id }, i) => {
    const p = options.prior?.get(id)
    if (p) {prior.set(i, { x: p.x, y: p.y })}
  })
  return {
    aspect: options.aspect, size: nodes.length, prior,
    groups: scene.islands.map(group => group.pages.map(page)),
    shared: scene.between.map(item => ({ page: page(item.page), groups: item.islands.map(island) })),
    edges: edges.map(edge => [page(edge.source), page(edge.target)]),
    bundles: scene.bundles.map(({ a, b, count }) => [island(a), island(b), count]),
  }
}

export function unpack(scene: Scene, result: LayoutResult): Arrangement {
  const places = new Map<string, Point>(), outlines = new Map<string, Array<Point>>()
  scene.graph.nodes.forEach(({ id }, i) => {
    const point = result.places.get(i)
    if (!point) {throw new Error('Missing page position')}
    places.set(id, point)
  })
  scene.islands.forEach(({ id }, i) => {
    const outline = result.outlines[i]
    if (!outline) {throw new Error('Missing island outline')}
    outlines.set(id, outline)
  })
  return { places, outlines }
}

function spaced({ groups, prior }: LayoutInput) {
  const home = new Map<number, number>()
  groups.forEach((pages, i) => {for (const page of pages) {home.set(page, i)}})
  const grid = new Grid<Point & { island?: number }>(ISLAND_GAP)
  for (const [id, point] of prior) {
    // Also reject values too large for a grid index to advance by one cell.
    if (![point.x, point.y].every(n => Number.isFinite(n) && Math.abs(n) < Number.MAX_SAFE_INTEGER)) {return false}
    const island = home.get(id)
    if (grid.some(point, ISLAND_GAP, other => {
      const gap = island === undefined || other.island === undefined || island === other.island ? PAGE_GAP : ISLAND_GAP
      return distance(point, other) < gap - 1e-6
    })) {return false}
    grid.add({ ...point, island })
  }
  return true
}

function validOutlines(groups: Array<Array<Point>>, shared: Array<Point>, pad: number) {
  const outlines = groups.map(points => outlineOf(points, pad))
  const boxes = outlines.map(hull => ({ ...boundsOf(hull), hull })).sort((a, b) => a.left - b.left)
  for (const [i, box] of boxes.entries()) {
    for (let j = i + 1; j < boxes.length; j++) {
      const other = boxes[j]
      if (!other || other.left > box.right) {break}
      if (other.bottom >= box.top && other.top <= box.bottom && overlap(box.hull, other.hull)) {return}
    }
    if (shared.some(p => p.x >= box.left && p.x <= box.right && p.y >= box.top && p.y <= box.bottom &&
      inside(box.hull, p))) {return}
  }
  return outlines
}

function savedOutlines(input: LayoutInput) {
  if (!input.size) {return []}
  if (!input.prior.size || !spaced(input)) {return}
  const known = (page: number) => input.prior.get(page) ?? []
  const groups = input.groups.map(pages => pages.flatMap(known))
  const centres = groups.map(points => points.length ? centre(points) : undefined)
  const shared: Array<Point> = []
  for (const item of input.shared) {
    const p = input.prior.get(item.page)
    if (!p) {continue}
    shared.push(p)
    if (item.groups.length !== 2) {continue}
    const [a, b] = item.groups.map(i => centres[i])
    if (!a || !b) {continue}
    const dx = b.x - a.x, dy = b.y - a.y
    const along = (p.x - a.x) * dx + (p.y - a.y) * dy
    if (along < 0 || along > dx * dx + dy * dy) {return}
  }
  // A tight imported arrangement can leave less room for decoration than a fresh one.
  return validOutlines(groups, shared, 34) ?? validOutlines(groups, shared, 1)
}

export function restore(input: LayoutInput): LayoutResult | undefined {
  if (input.prior.size !== input.size) {return}
  const outlines = savedOutlines(input)
  if (outlines) {return { places: input.prior, outlines }}
}

export function layout(input: LayoutInput): LayoutResult {
  const outlines = savedOutlines(input)
  if (outlines && input.prior.size === input.size) {return { places: input.prior, outlines }}
  return pack(input, outlines ? input.prior : new Map<number, Point>())
}

export function arrange(scene: Scene, options: Options): Arrangement {
  return unpack(scene, layout(layoutInput(scene, options)))
}
