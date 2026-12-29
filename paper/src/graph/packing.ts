import { boundsOf, centre, distance, Grid } from './geometry'
import type { Point } from './geometry'
import type { LayoutInput, Spots } from './islands'

export const PAGE_GAP = 44
export const ISLAND_GAP = 120
const ANGLE = Math.PI * (3 - Math.sqrt(5))
const STEP = 34
/** Between the circles of two groups, and from the last page of a folder to its edge. */
const GROUP_GAP = 46
const MARGIN = 40
const FOLDER_GAP = ISLAND_GAP + 80

function spiral(i: number): Point {
  const r = STEP * Math.sqrt(i + 0.5)
  return { x: Math.cos(i * ANGLE) * r, y: Math.sin(i * ANGLE) * r }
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
  /** It stood here the last time. */
  kept: boolean
}

const middle = (values: Array<number>) => values.sort((a, b) => a - b)[values.length >> 1] ?? 0

/** Pages of one group. Those that stood together before keep their places, the others fill the room around them. */
function makeDisc(pages: Array<number>, id: number, links: Links, prior: Spots): Disc {
  const local = new Map<number, Point>()
  const grid = new Grid<Point>(PAGE_GAP)
  const missing: Array<number> = []
  const known = pages.flatMap(page => prior.get(page) ?? [])
  const heart = { x: middle(known.map(p => p.x)), y: middle(known.map(p => p.y)) }
  // A page that came from another group is far from this one and gets a new place.
  const reach = STEP * 1.5 * Math.sqrt(pages.length) + PAGE_GAP * 2
  for (const page of pages) {
    const point = prior.get(page)
    if (point && distance(point, heart) <= reach && !grid.some(point, PAGE_GAP, p => distance(p, point) < PAGE_GAP - 1e-6)) {
      local.set(page, point)
      grid.add(point)
    } else {missing.push(page)}
  }
  const kept = local.size > 0
  const origin = kept ? centre([...local.values()]) : { x: 0, y: 0 }
  const sites: Array<Site> = []
  let i = 0
  for (const page of missing) {
    for (;;) {
      const offset = spiral(i++)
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
  return { ...mid, id, radius: radius + PAGE_GAP / 2, local, weights: new Map(), gaps: new Map(), kept }
}

const around = Array.from({ length: 24 }, (_, i) => ({
  x: Math.cos(i * Math.PI / 12), y: Math.sin(i * Math.PI / 12),
}))

/** Discs that stood somewhere stay there. Those that have grown push their neighbours just far enough away. */
function settle(discs: Array<Disc>, gap: (a: Disc, b: Disc) => number) {
  const close = (a: Disc, b: Disc) => distance(a, b) < gap(a, b) - 1e-6
  for (let pass = 0; pass < 60; pass++) {
    let calm = true
    for (const [i, a] of discs.entries()) {
      for (let j = i + 1; j < discs.length; j++) {
        const b = discs[j]
        if (!b || !close(a, b)) {continue}
        calm = false
        const d = distance(a, b), push = (gap(a, b) - d) / 2 + 0.01
        const x = d ? (b.x - a.x) / d : Math.cos(j * ANGLE), y = d ? (b.y - a.y) / d : Math.sin(j * ANGLE)
        a.x -= x * push; a.y -= y * push
        b.x += x * push; b.y += y * push
      }
    }
    if (calm) {return discs}
  }
  // Too crowded to be repaired by pushing: whoever still overlaps finds a new place.
  const free: Array<Disc> = []
  for (const disc of discs) {if (!free.some(other => close(other, disc))) {free.push(disc)}}
  return free
}

function packDiscs(discs: Array<Disc>, aspect: number, room: number) {
  const gap = (a: Disc, b: Disc) => a.radius + b.radius + (a.gaps.get(b.id) ?? room)
  const frontier = new Set<Disc>()
  const waiting = new Set(discs)
  const scores = new Map<number, number>()
  const biggest = discs.reduce((r, d) => Math.max(r, d.radius), 0), smallest = discs.reduce((r, d) => Math.min(r, d.radius), biggest)
  const maxGap = discs.reduce((n, d) => Math.max(n, ...d.gaps.values()), room)
  const grid = new Grid<Disc>(biggest + maxGap)
  const stretch = Math.sqrt(aspect)
  let cx = 0, cy = 0
  function put(disc: Disc) {
    waiting.delete(disc)
    const count = discs.length - waiting.size
    cx += (disc.x - cx) / count
    cy += (disc.y - cy) / count
    frontier.add(disc)
    grid.add(disc)
    for (const [id, value] of disc.weights) {scores.set(id, (scores.get(id) ?? 0) + value)}
  }
  for (const disc of settle(discs.filter(d => d.kept), gap)) {put(disc)}
  while (waiting.size) {
    let next = waiting.values().next().value
    if (!next) {break}
    for (const d of waiting) {
      if ((scores.get(d.id) ?? 0) > (scores.get(next.id) ?? 0)) {next = d}
    }
    const disc = next
    disc.x = disc.y = 0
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
      // Once even the smallest disc cannot touch this one, it is inside the pack.
      if (!open && disc.radius === smallest && !disc.gaps.size && !anchor.gaps.size) {frontier.delete(anchor)}
    }
    put(disc)
  }
}

function standBetween(discs: Array<Disc>, shared: LayoutInput['shared'], prior: Spots, places: Spots) {
  const grid = new Grid<Point>(PAGE_GAP)
  const reach = discs.reduce((max, d) => Math.max(max, d.radius + PAGE_GAP), ISLAND_GAP)
  const occupied = new Grid<Disc>(reach)
  for (const d of discs) {occupied.add(d)}
  const starts = new Map<string, number>()
  for (const { page, areas } of shared) {
    const parents = areas.flatMap(i => discs[i] ?? [])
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
    const key = [...areas].sort((i, j) => i - j).join(',')
    let i = starts.get(key) ?? 0, before = prior.get(page)
    for (;;) {
      const offset = i === 0 ? { x: 0, y: 0 } : spiral(i)
      const p = before ?? { x: middle.x + offset.x, y: middle.y + offset.y }
      if (before) {before = undefined} else {i++}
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

/** Groups inside a folder become one disc, and the folders are packed in the same way. */
function folderDisc(id: number, discs: Array<Disc>): Disc {
  const points = new Map(discs.flatMap(disc => [...disc.local].map(([page, p]) => [page, { x: disc.x + p.x, y: disc.y + p.y }] as const)))
  const box = boundsOf([...points.values()]), x = (box.left + box.right) / 2, y = (box.top + box.bottom) / 2
  const local = new Map([...points].map(([page, p]) => [page, { x: p.x - x, y: p.y - y }]))
  const radius = [...local.values()].reduce((r, p) => Math.max(r, Math.hypot(p.x, p.y)), 0) + MARGIN
  return { id, x, y, radius, local, weights: new Map(), gaps: new Map(), kept: discs.some(disc => disc.kept) }
}

const connect = (disc: Disc | undefined, to: number, weight: number) => disc?.weights.set(to, (disc.weights.get(to) ?? 0) + weight)

export function pack({ areas, edges, ties, shared, aspect, prior }: LayoutInput): Spots {
  const wide = Math.min(3, Math.max(1 / 3, aspect || 1))
  const home = new Map<number, { area: number; group: number }>(), links: Links = new Map()
  areas.forEach((groups, area) => groups.forEach((pages, group) => {
    for (const page of pages) {home.set(page, { area, group }); links.set(page, [])}
  }))
  const pulls: Array<[area: number, a: number, b: number]> = []
  for (const [from, to] of edges) {
    const a = home.get(from), b = home.get(to)
    if (!a || !b || a.area !== b.area) {continue}
    if (a.group === b.group) {links.get(from)?.push(to); links.get(to)?.push(from)}
    else {pulls.push([a.area, a.group, b.group])}
  }
  const groups = areas.map(area => area.map((pages, i) => makeDisc(pages, i, links, prior)))
  for (const [area, a, b] of pulls) {connect(groups[area]?.[a], b, 1); connect(groups[area]?.[b], a, 1)}
  const discs = groups.map((list, i) => {
    packDiscs(list, areas.length === 1 ? wide : 1.15, GROUP_GAP)
    return folderDisc(i, list)
  })
  for (const [a, b, count] of ties) {connect(discs[a], b, count); connect(discs[b], a, count)}
  const counts = new Map<number, number>()
  for (const item of shared) {
    for (const a of item.areas) {
      for (const b of item.areas) {
        const one = discs[a], two = discs[b]
        if (!one || !two || one === two) {continue}
        connect(one, b, 1.5)
        const key = a * discs.length + b, count = (counts.get(key) ?? 0) + 1
        counts.set(key, count)
        one.gaps.set(b, Math.max(FOLDER_GAP, 2 * (STEP * Math.sqrt(count) + PAGE_GAP), Math.abs(one.radius - two.radius) / 2))
      }
    }
  }
  packDiscs(discs, wide, FOLDER_GAP)
  const places: Spots = new Map()
  for (const disc of discs) {
    for (const [page, p] of disc.local) {places.set(page, { x: disc.x + p.x, y: disc.y + p.y })}
  }
  standBetween(discs, shared, prior, places)
  return places
}
