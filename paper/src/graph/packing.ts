import { centre, distance, Grid, outlineOf } from './geometry'
import type { Point } from './geometry'
import type { LayoutInput, LayoutResult } from './islands'

export const PAGE_GAP = 44
export const ISLAND_GAP = 120
const ANGLE = Math.PI * (3 - Math.sqrt(5))
const STEP = 34

function spiral(i: number, aspect = 1): Point {
  const r = STEP * Math.sqrt(i + 0.5)
  return { x: Math.cos(i * ANGLE) * r * Math.max(1, aspect), y: Math.sin(i * ANGLE) * r / Math.min(1, aspect) }
}

type Site = Point & { page: number }
type Links = Map<number, Array<number>>

// Fill neighbouring sites in breadth-first order, then trade nearby sites when doing so
// shortens links. Moving the occupants, not the sites, keeps the minimum distance exact.
function fill(sites: Array<Site>, pages: Array<number>, links: Links, places: Map<number, Point>) {
  const remaining = new Set(pages)
  const order: Array<number> = []
  const degree = (page: number) => links.get(page)?.length ?? 0
  for (const start of [...pages].sort((a, b) => degree(b) - degree(a))) {
    if (!remaining.delete(start)) {continue}
    let head = order.length
    order.push(start)
    while (head < order.length) {
      const page = order[head++]
      if (page === undefined) {continue}
      for (const next of links.get(page) ?? []) {
        if (remaining.delete(next)) {order.push(next)}
      }
    }
  }
  const band = (site: Site) => Math.floor(site.y / (PAGE_GAP * 2))
  sites.sort((a, b) => band(a) - band(b) || (band(a) % 2 ? b.x - a.x : a.x - b.x))
  const grid = new Grid<Site>(ISLAND_GAP)
  sites.forEach((site, i) => {
    site.page = order[i] ?? site.page
    places.set(site.page, { x: site.x, y: site.y })
    grid.add(site)
  })

  function cost(site: Site, at: Site, except: number) {
    let sum = 0
    for (const other of links.get(site.page) ?? []) {
      const p = places.get(other)
      if (p && other !== except) {sum += (p.x - at.x) ** 2 + (p.y - at.y) ** 2}
    }
    return sum
  }
  for (let pass = 0; pass < 8; pass++) {
    let improved = false
    for (const a of sites) {
      if (!degree(a.page)) {continue}
      let best = a, saving = 0
      grid.some(a, ISLAND_GAP, b => {
        if (b === a || distance(a, b) > ISLAND_GAP) {return false}
        const gain = cost(a, a, b.page) + cost(b, b, a.page) - cost(a, b, b.page) - cost(b, a, a.page)
        if (gain > saving) {best = b; saving = gain}
        return false
      })
      if (best === a) {continue}
      const page = a.page
      a.page = best.page
      best.page = page
      places.set(a.page, { x: a.x, y: a.y })
      places.set(best.page, { x: best.x, y: best.y })
      improved = true
    }
    if (!improved) {break}
  }
}

interface Disc extends Point {
  id: number
  radius: number
  local: Map<number, Point>
  weights: Map<number, number>
  gaps: Map<number, number>
}

function makeDisc(pages: Array<number>, id: number, links: Links, prior: Map<number, Point>, aspect: number): Disc {
  const local = new Map<number, Point>()
  const grid = new Grid<Point>(PAGE_GAP)
  const missing: Array<number> = []
  for (const page of pages) {
    const point = prior.get(page)
    if (point) {local.set(page, point); grid.add(point)}
    else {missing.push(page)}
  }
  const origin = local.size ? centre([...local.values()]) : { x: 0, y: 0 }
  const sites: Array<Site> = []
  let i = 0
  for (const page of missing) {
    for (;;) {
      const offset = spiral(i++, aspect)
      const site = { page, x: origin.x + offset.x, y: origin.y + offset.y }
      if (grid.some(site, PAGE_GAP, p => distance(p, site) < PAGE_GAP)) {continue}
      grid.add(site)
      sites.push(site)
      break
    }
  }
  fill(sites, missing, links, local)
  const mid = centre([...local.values()])
  let radius = 0
  for (const [page, point] of local) {
    radius = Math.max(radius, distance(point, mid))
    local.set(page, { x: point.x - mid.x, y: point.y - mid.y })
  }
  return { id, x: 0, y: 0, radius, local, weights: new Map(), gaps: new Map() }
}

const gap = (a: Disc, b: Disc) => a.radius + b.radius + (a.gaps.get(b.id) ?? ISLAND_GAP + 80)
const around = Array.from({ length: 24 }, (_, i) => ({
  x: Math.cos(i * Math.PI / 12), y: Math.sin(i * Math.PI / 12),
}))

function packDiscs(discs: Array<Disc>, aspect: number) {
  const frontier = new Set<Disc>()
  const waiting = new Set(discs)
  const scores = new Map<number, number>()
  const biggest = discs.reduce((r, d) => Math.max(r, d.radius), 0)
  const maxGap = discs.reduce((n, d) => Math.max(n, ...d.gaps.values()), ISLAND_GAP + 80)
  const grid = new Grid<Disc>(biggest + maxGap)
  const stretch = Math.sqrt(aspect)
  let cx = 0, cy = 0
  while (waiting.size) {
    let next = waiting.values().next().value
    if (!next) {break}
    for (const d of waiting) {
      if ((scores.get(d.id) ?? 0) > (scores.get(next.id) ?? 0)) {next = d}
    }
    const disc = next
    waiting.delete(disc)
    let least = Infinity
    const weights = scores.get(disc.id) ?? 0
    const neighbours = [...disc.weights.keys()].flatMap(id => {
      const other = discs[id]
      return other && !waiting.has(other) ? other : []
    })
    const reach = biggest + disc.radius + maxGap
    // Tangency candidates keep the pack tight. The centre cost favours the longer axis.
    for (const anchor of frontier) {
      const span = gap(anchor, disc)
      let open = false
      for (const direction of around) {
        const p = { x: anchor.x + span * direction.x, y: anchor.y + span * direction.y }
        let cost = Math.hypot((p.x - cx) / stretch, (p.y - cy) * stretch)
        if (open && cost >= least) {continue}
        if (grid.some(p, reach, d => distance(p, d) < gap(d, disc) - 1e-6)) {continue}
        open = true
        for (const d of neighbours) {
          const weight = disc.weights.get(d.id) ?? 0
          cost += 2 * weight / weights * (distance(p, d) - gap(disc, d))
        }
        if (cost < least) {least = cost; disc.x = p.x; disc.y = p.y}
      }
      // Once even a single page cannot touch this island, it is inside the pack.
      if (!open && !disc.radius && !disc.gaps.size && !anchor.gaps.size) {frontier.delete(anchor)}
    }
    const count = discs.length - waiting.size
    cx += (disc.x - cx) / count
    cy += (disc.y - cy) / count
    frontier.add(disc)
    grid.add(disc)
    for (const [id, value] of disc.weights) {scores.set(id, (scores.get(id) ?? 0) + value)}
  }
}

function standBetween(discs: Array<Disc>, shared: LayoutInput['shared'], places: Map<number, Point>) {
  const grid = new Grid<Point>(PAGE_GAP)
  const reach = discs.reduce((max, d) => Math.max(max, d.radius + PAGE_GAP), ISLAND_GAP)
  const occupied = new Grid<Disc>(reach)
  for (const d of discs) {occupied.add(d)}
  const starts = new Map<string, number>()
  for (const { page, groups } of shared) {
    const parents = groups.flatMap(i => discs[i] ?? [])
    const [a, b] = parents
    if (!a || !b) {continue}
    const length = distance(a, b)
    const middle = centre(parents)
    if (parents.length === 2) {
      // Centre shared pages in the gap even when the two radii differ.
      const offset = (a.radius - b.radius) / (2 * length)
      middle.x += (b.x - a.x) * offset
      middle.y += (b.y - a.y) * offset
    }
    const key = [...groups].sort((i, j) => i - j).join(',')
    let i = starts.get(key) ?? 0
    for (;;) {
      const offset = i === 0 ? { x: 0, y: 0 } : spiral(i)
      i++
      const p = { x: middle.x + offset.x, y: middle.y + offset.y }
      if (parents.length === 2) {
        const along = ((p.x - a.x) * (b.x - a.x) + (p.y - a.y) * (b.y - a.y)) / (length * length)
        if (along <= 0.1 || along >= 0.9) {continue}
      }
      if (occupied.some(p, reach, d => distance(p, d) < d.radius + PAGE_GAP) ||
        grid.some(p, PAGE_GAP, q => distance(p, q) < PAGE_GAP)) {continue}
      grid.add(p)
      places.set(page, p)
      starts.set(key, i)
      break
    }
  }
}

export function pack(input: LayoutInput, prior: Map<number, Point>): LayoutResult {
  const { groups, edges, bundles, shared } = input
  const aspect = Math.min(3, Math.max(1 / 3, input.aspect || 1))
  const home = new Map<number, number>(), links: Links = new Map()
  groups.forEach((pages, i) => {
    for (const page of pages) {home.set(page, i); links.set(page, [])}
  })
  for (const [a, b] of edges) {
    if (home.get(a) === home.get(b)) {links.get(a)?.push(b); links.get(b)?.push(a)}
  }
  const discs = groups.map((pages, i) => makeDisc(pages, i, links, prior, groups.length === 1 ? aspect : 1))
  const connect = (a: number, b: number, weight: number) => {
    const d = discs[a]
    if (d) {d.weights.set(b, (d.weights.get(b) ?? 0) + weight)}
  }
  for (const [a, b, count] of bundles) {connect(a, b, count); connect(b, a, count)}
  const counts = new Map<number, number>()
  for (const item of shared) {
    for (const a of item.groups) {
      for (const b of item.groups) {
        if (a === b) {continue}
        connect(a, b, 1.5)
        const key = a * groups.length + b
        const count = (counts.get(key) ?? 0) + 1
        counts.set(key, count)
        const one = discs[a], two = discs[b]
        if (one && two) {
          const room = 2 * (STEP * Math.sqrt(count) + PAGE_GAP)
          one.gaps.set(b, Math.max(ISLAND_GAP + 80, room, Math.abs(one.radius - two.radius) / 2))
        }
      }
    }
  }
  packDiscs(discs, aspect)
  const places = new Map<number, Point>()
  const outlines = discs.map(d => {
    const points: Array<Point> = []
    for (const [page, local] of d.local) {
      const p = { x: d.x + local.x, y: d.y + local.y }
      places.set(page, p)
      points.push(p)
    }
    return outlineOf(points)
  })
  standBetween(discs, shared, places)
  return { places, outlines }
}
