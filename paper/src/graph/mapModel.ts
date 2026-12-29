import type { Area, Atlas, Group, Hit } from './atlas'
import { bundleRoutes } from './bundleRoutes'
import type { BundleRoute } from './bundleRoutes'
import type { SheetNode } from './data'
import { boundsOf, inside } from './geometry'
import type { Point } from './geometry'
import type { Circle, Ground } from './islands'
import { PAGE_GAP } from './packing'
import { toGraph } from './layout'
import type { View } from './layout'
import type { Ink } from './sheet'

export type Box = ReturnType<typeof boundsOf>
export interface PageDot extends Point { node: SheetNode; group?: string; near: Set<PageDot> }
export type GroupCircle = Group & Circle
export interface AreaShape extends Area, Box, Point { path: Path2D; outline: Array<Point> }
export interface FolderLine { a: string; b: string; count: number; width: number; route: BundleRoute }

/** What the reader has done to the sheet. A new object means that the sheet looks different. */
export interface Look { selected: Hit | null; hover: Hit | null; picked: ReadonlySet<string>; ink: Ink }
/** The thing the sheet is asked about, and everything it is linked to. */
export interface Focus {
  page?: PageDot
  group?: GroupCircle
  area?: AreaShape
  /** The strongest links of the group. */
  ties: Array<{ to: GroupCircle; count: number }>
  /** Groups that stay bright. */
  bright: Set<string>
  dim: boolean
}

/** Pages between neighbours on the screen from which dots can be told apart, joined by lines and named. */
export const DOTS = 13, LINES = 17, NAMES = 24
export const spacing = (k: number) => PAGE_GAP * k
/** From 0 to 1 while `x` goes between the two. */
export const ease = (x: number, from: number, to: number) => Math.min(1, Math.max(0, (x - from) / (to - from)))

const MOST_TIES = 10

/** A closed curve through the middles of the sides. It starts where its last bend ends, so it closes without a cut. */
function smooth(points: ReadonlyArray<Point>) {
  const path = new Path2D()
  let last = points.at(-1)
  const before = points.at(-2) ?? last
  if (!last || !before) {return path}
  path.moveTo((before.x + last.x) / 2, (before.y + last.y) / 2)
  for (const p of points) {
    path.quadraticCurveTo(last.x, last.y, (last.x + p.x) / 2, (last.y + p.y) / 2)
    last = p
  }
  path.closePath()
  return path
}

/** The map prepared for drawing and for the pointer. */
export function mapModel(atlas: Atlas, ground: Ground) {
  const groups = new Map(atlas.areas.flatMap(area => area.groups.flatMap(group => {
    const circle = ground.circles.get(group.id)
    return circle ? [[group.id, { ...group, ...circle }] as const] : []
  })))
  const areas = new Map(atlas.areas.map((area): [string, AreaShape] => {
    const outline = ground.outlines.get(area.id) ?? [], box = boundsOf(outline)
    return [area.id, { ...area, ...box, x: (box.left + box.right) / 2, y: (box.top + box.bottom) / 2, outline, path: smooth(outline) }]
  }))
  const pages = new Map<string, PageDot>()
  for (const node of atlas.graph.nodes) {
    const place = ground.places.get(node.id)
    if (place) {pages.set(node.id, { x: place.x, y: place.y, node, group: atlas.home.get(node.id), near: new Set() })}
  }
  const inner: Array<[PageDot, PageDot]> = []
  for (const { source, target } of atlas.graph.edges) {
    const a = pages.get(source), b = pages.get(target)
    if (!a || !b) {continue}
    a.near.add(b)
    b.near.add(a)
    if (a.group !== undefined && a.group === b.group) {inner.push([a, b])}
  }
  const routes = bundleRoutes(ground), most = atlas.ties[0]?.count ?? 1
  const lines = (ties: Atlas['ties']) => ties.flatMap((tie): Array<FolderLine> => {
    const route = routes(tie)
    return route ? [{ ...tie, route, width: 1 + 7 * Math.sqrt(tie.count / most) }] : []
  })
  const of = (id: string) => atlas.ties.filter(tie => tie.a === id || tie.b === id)
  const box = boundsOf([...ground.places.values(), ...[...ground.outlines.values()].flat()])
  /** What has to be seen to look at a thing: a page with all its neighbours, a group, a folder, or the whole map. */
  function region(hit: Hit | null): Box {
    const page = hit?.kind === 'page' ? pages.get(hit.id) : undefined
    if (page) {
      const { left, right, top, bottom } = boundsOf([page, ...page.near])
      return { left: left - 60, right: right + 60, top: top - 40, bottom: bottom + 40 }
    }
    const group = hit?.kind === 'group' ? groups.get(hit.id) : undefined
    if (group) {return { left: group.x - group.r, right: group.x + group.r, top: group.y - group.r, bottom: group.y + group.r }}
    return hit?.kind === 'area' && atlas.whole ? areas.get(hit.id) ?? box : box
  }
  const main = lines([...new Set(atlas.areas.flatMap(area => of(area.id)[0] ?? []))])

  const ranked = [...pages.values()].sort((a, b) => b.node.degree - a.node.degree), first = ranked[0]

  return {
    whole: atlas.whole, groups, areas, pages, inner,
    /** The most linked pages and the largest groups first. */
    ranked,
    large: [...groups.values()].sort((a, b) => b.pages.length - a.pages.length),
    box, region,
    /** The place of a thing, if it is on the map. */
    place: ({ kind, id }: Hit): Point | undefined => (kind === 'page' ? pages : kind === 'group' ? groups : areas).get(id),
    fit(w: number, h: number, hit: Hit | null = null): View {
      if (!pages.size) {return { x: w / 2, y: h / 2, k: 1 }}
      const { left, right, top, bottom } = region(hit)
      const k = Math.min(1.25, Math.max(1, w - (hit ? 60 : 72)) / (right - left), Math.max(1, h - (hit ? 100 : 104)) / (bottom - top))
      return { k, x: (w - (left + right) * k) / 2, y: (h - (top + bottom) * k) / 2 + 12 }
    },
    /** From afar the pointer meets groups, and single pages once they can be told apart. */
    at(view: View, x: number, y: number): Hit | null {
      const p = toGraph(view, x, y)
      if (spacing(view.k) >= DOTS) {
        let best: PageDot | undefined, least = Infinity
        for (const page of pages.values()) {
          const d = Math.hypot(page.x - p.x, page.y - p.y) * view.k
          if (d < least && d <= dotRadius(page, view.k) + 5) {best = page; least = d}
        }
        if (best) {return { kind: 'page', id: best.node.id }}
      }
      for (const group of groups.values()) {if (Math.hypot(group.x - p.x, group.y - p.y) <= group.r) {return { kind: 'group', id: group.id }}}
      if (!atlas.whole) {return null}
      const area = [...areas.values()].find(item => p.x > item.left && p.x < item.right && p.y > item.top && p.y < item.bottom && inside(item.outline, p))
      return area ? { kind: 'area', id: area.id } : null
    },
    /** Pages between two corners of a frame. */
    within(view: View, a: Point, b: Point) {
      const from = toGraph(view, Math.min(a.x, b.x), Math.min(a.y, b.y)), to = toGraph(view, Math.max(a.x, b.x), Math.max(a.y, b.y))
      return [...pages.values()].flatMap(p => p.x >= from.x && p.x <= to.x && p.y >= from.y && p.y <= to.y ? [p.node.id] : [])
    },
    /** The nearest thing of the same kind on that side, or the same thing at the edge of the map. */
    toward(hit: Hit | null, dx: number, dy: number): Hit | null {
      if (!hit) {return first ? { kind: 'page', id: first.node.id } : null}
      const things = hit.kind === 'page' ? pages : hit.kind === 'group' ? groups : areas, from = things.get(hit.id)
      if (!from) {return hit}
      let id = hit.id, least = Infinity
      for (const [other, p] of things) {
        const along = (p.x - from.x) * dx + (p.y - from.y) * dy, across = Math.abs((p.x - from.x) * dy) + Math.abs((p.y - from.y) * dx)
        if (along <= 0 || across > along * 2) {continue}
        const cost = Math.hypot(along, across) + across
        if (cost < least) {id = other; least = cost}
      }
      return { kind: hit.kind, id }
    },
    /** Lines between folders: one of each folder at rest, all of the folder that is asked about. */
    folderLines: ({ area, dim }: Focus) => area ? lines(of(area.id)) : dim ? [] : main,
    focus({ selected, hover }: Look): Focus {
      const hit = hover && !(selected?.kind === 'page' && hover.kind !== 'page') ? hover : selected
      const page = hit?.kind === 'page' ? pages.get(hit.id) : undefined
      const group = hit?.kind === 'group' ? groups.get(hit.id) : undefined
      const area = hit?.kind === 'area' && atlas.whole ? areas.get(hit.id) : undefined
      const ties = group ? [...atlas.near.get(group.id) ?? []].sort((a, b) => b[1] - a[1]).slice(0, MOST_TIES)
        .flatMap(([id, count]) => {const to = groups.get(id); return to ? [{ to, count }] : []}) : []
      const bright = new Set([...group ? [group.id, ...ties.map(tie => tie.to.id)] : [], ...page ? [page, ...page.near].flatMap(p => p.group ?? []) : []])
      return { page, group, area, ties, bright, dim: !!page || !!group }
    },
  }
}
export type MapModel = ReturnType<typeof mapModel>

/** How large a page is drawn: by its links, by the scale, and never so large that neighbours touch. */
export function dotRadius({ node }: PageDot, k: number) {
  const links = Math.min(12, node.degree), grow = Math.max(0.32, Math.min(1.35, (k / 0.8) ** 0.62))
  return Math.min(grow * (3 + links * 0.34), spacing(k) * (0.13 + links * 0.011))
}
