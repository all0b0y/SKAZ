import { bundleRoutes } from './bundleRoutes'
import type { BundleRoute } from './bundleRoutes'
import type { SheetNode } from './data'
import { boundsOf } from './geometry'
import { pageLines, trace } from './islandLines'
import type { PageLine } from './islandLines'
import type { Arrangement, Point } from './islands'
import { labelSpot, Taken, textPen } from './labels'
import type { Box } from './labels'
import { toScreen } from './layout'
import type { View } from './layout'
import type { Scene } from './scene'
import type { Ink } from './sheet'

export const FAR = 0.8
const MAX_DOTS = 1500
const SURE_NAMES = 12
export interface Hit { kind: 'page' | 'island'; id: string }
interface Label { box: Box; hit: Hit }
interface Page extends Point {
  hit: Hit
  node: SheetNode
  home?: string
  near: Map<Page, PageLine>
  connected: boolean
}
interface Dot extends Point { page: Page; r: number }

function pathOf(points: Array<Point>) {
  const path = new Path2D()
  let previous = points.at(-1)
  const first = points[0]
  if (previous && first) {
    path.moveTo((previous.x + first.x) / 2, (previous.y + first.y) / 2)
    for (const p of points) {
      path.quadraticCurveTo(previous.x, previous.y, (previous.x + p.x) / 2, (previous.y + p.y) / 2)
      previous = p
    }
    path.closePath()
  }
  return path
}

function prepare(scene: Scene, arrangement: Arrangement) {
  const home = new Map<string, string>()
  const islands = scene.islands.map(island => {
    const outline = arrangement.outlines.get(island.id) ?? []
    const hit: Hit = { kind: 'island', id: island.id }
    for (const page of island.pages) {home.set(page, island.id)}
    return { ...island, hit, ...boundsOf(outline), path: pathOf(outline) }
  }).sort((a, b) => b.pages.length - a.pages.length)
  const pages = new Map<string, Page>()
  for (const node of scene.graph.nodes) {
    const point = arrangement.places.get(node.id)
    if (point) {
      pages.set(node.id, { ...point, node, home: home.get(node.id), connected: false,
        hit: { kind: 'page', id: node.id }, near: new Map() })
    }
  }
  const links: Array<PageLine> = []
  for (const { source, target, line } of scene.graph.edges) {
    const a = pages.get(source), b = pages.get(target)
    if (!a || !b) {continue}
    const edge = { a, b, kind: line, inner: a.home !== undefined && a.home === b.home }
    links.push(edge)
    a.near.set(b, edge)
    b.near.set(a, edge)
    if (line === 'connection') {a.connected = true; b.connected = true}
  }
  const rank = (p: Page) => p.node.degree + (p.home === undefined ? 20 : 0) + (p.connected ? 16 : 0)
  const ordered = [...pages.values()].sort((a, b) => rank(b) - rank(a))
  const bounds = boundsOf([...arrangement.places.values(), ...[...arrangement.outlines.values()].flat()])
  return { islands, bounds, ordered, pages, drawLines: pageLines(links) }
}

type Land = ReturnType<typeof prepare>['islands'][number]
type Pen = ReturnType<typeof textPen>

function shorten(name: string, room: number, pen: Pen) {
  if (pen.measure(name, 620, 13) <= room) {return name}
  const chars = Array.from(name)
  let lo = 0, hi = chars.length
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2)
    if (pen.measure(chars.slice(0, mid).join('') + '…', 620, 13) <= room) {lo = mid}
    else {hi = mid}
  }
  return chars.slice(0, lo).join('').trimEnd() + '…'
}

function title(land: Land, view: View, width: number, height: number, pen: Pen, taken: Taken, marks: Taken, ensure: boolean) {
  const left = view.x + land.left * view.k, right = view.x + land.right * view.k
  const top = view.y + land.top * view.k, bottom = view.y + land.bottom * view.k
  if (left > width || right < 0 || top > height || bottom < 0) {return}
  const count = String(land.pages.length), digits = pen.measure(count, 450, 12)
  const limit = Math.min(width - 32 - digits, Math.max(150, right - left + 40))
  const name = shorten(land.name, limit, pen)
  const w = pen.measure(name, 620, 13) + 7 + digits
  const within = (a: number) => Math.max(8, Math.min(width - w - 8, a))
  // Centre the name on the part in view, so it never ends up over another island.
  const x = within((Math.max(0, left) + Math.min(width, right) - w) / 2)
  const y = Math.max(20, Math.min(height - 10, top - 8))
  const tryAt = (a: number, b: number, avoidDots = true) => {
    const box: Box = [a - 4, b - 13, a + w + 4, b + 5]
    if (box[0] < 0 || box[1] < 0 || box[2] > width || box[3] > height ||
        taken.has(box) || (avoidDots && marks.has(box))) {return}
    taken.add(box)
    return { box, x: a, y: b, name, count, countX: a + w - digits }
  }
  for (const offset of [0, -20, 20, -40, 40]) {
    const spot = tryAt(x, y + offset)
    if (spot) {return spot}
  }
  if (ensure) {
    for (let offset = 0; offset < Math.min(height, bottom) - y; offset += 20) {
      for (const b of [y - offset, y + offset]) {
        for (const a of [x, within(left - w / 2), within(right - w / 2)]) {
          const spot = tryAt(a, b, false)
          if (spot) {return spot}
        }
      }
    }
  }
}

function countLabel(ctx: CanvasRenderingContext2D, route: BundleRoute, view: View, taken: Taken, marks: Taken,
  pen: Pen, ink: Ink, w: number, h: number) {
  const text = String(route.count), width = pen.measure(text, 620, 12)
  const r = Math.max(11, width / 2 + 4)
  for (const point of route.spots) {
    const { x, y } = toScreen(view, point)
    const box: Box = [x - r - 2, y - r - 2, x + r + 2, y + r + 2]
    if (box[0] < 0 || box[1] < 0 || box[2] > w || box[3] > h || taken.has(box) || marks.has(box)) {continue}
    taken.add(box)
    ctx.beginPath()
    ctx.arc(x, y, r, 0, Math.PI * 2)
    ctx.fillStyle = ink.paper
    ctx.fill()
    ctx.lineWidth = 1.4
    ctx.strokeStyle = ink.text
    ctx.stroke()
    ctx.strokeStyle = ink.paper
    pen.write(text, x - width / 2, y + 4, ink.text, 620, 12)
    break
  }
}

function drawDot(ctx: CanvasRenderingContext2D, { page, x, y, r }: Dot, ink: Ink, selected: boolean) {
  const shared = page.home === undefined, note = !shared && page.node.kind !== 'concept'
  const color = selected ? ink.accent : ink.text
  const circle = (radius: number) => {ctx.beginPath(); ctx.arc(x, y, radius, 0, Math.PI * 2)}
  circle(r + 1.6)
  ctx.fillStyle = ink.paper
  ctx.fill()
  circle(shared ? r * 0.6 : note ? r - 0.7 : r)
  ctx.lineWidth = 1.5
  if (note) {ctx.strokeStyle = selected ? color : ink.muted; ctx.stroke()}
  else {ctx.fillStyle = color; ctx.fill()}
  ctx.strokeStyle = color
  if (shared) {circle(r + 0.8); ctx.stroke()}
  if (selected) {circle(r + 4.5); ctx.stroke()}
}

export function islandSheet(scene: Scene, arrangement: Arrangement) {
  const { ordered, pages, islands, bounds, drawLines } = prepare(scene, arrangement)
  const widths = new Map<string, number>()
  let routes: Array<BundleRoute> | undefined
  let dots: Array<Dot> = [], labels: Array<Label> = []

  function fit(w: number, h: number) {
    if (!ordered.length) {return { x: 0, y: 0, k: 1 }}
    const freeW = Math.max(1, w - Math.max(40, Math.min(128, w * 0.3)))
    const freeH = Math.max(1, h - Math.max(56, Math.min(154, h * 0.4)))
    const k = Math.min(1.25, freeW / Math.max(1, bounds.right - bounds.left), freeH / Math.max(1, bounds.bottom - bounds.top))
    return { k, x: (w - (bounds.left + bounds.right) * k) / 2, y: (h - (bounds.top + bounds.bottom) * k) / 2 + 8 }
  }

  function paint(ctx: CanvasRenderingContext2D, view: View, w: number, h: number, ink: Ink,
    selected: string | null, hover: Hit | null, opacity: number) {
    const focus = pages.get(selected ?? (hover?.kind === 'page' ? hover.id : ''))
    const lit = (p: Page) => !focus || p === focus || focus.near.has(p)
    const bright = new Set<string>()
    if (focus) {
      if (focus.home !== undefined) {bright.add(focus.home)}
      for (const page of focus.near.keys()) {if (page.home !== undefined) {bright.add(page.home)}}
    }
    labels = []
    dots = []
    const scale = Math.min(1.35, Math.max(0.62, view.k ** 0.55))
    const add = (page: Page) => {
      const x = view.x + view.k * page.x, y = view.y + view.k * page.y
      if (x < 0 || y < 0 || x > w || y > h) {return}
      const r = scale * (page.home === undefined ? 5.6 : 3.6 + Math.min(8, page.node.degree) * 0.42)
      dots.push({ page, x, y, r })
    }
    for (const page of ordered) {
      add(page)
      if (dots.length > MAX_DOTS) {break}
    }
    const crowded = dots.length > MAX_DOTS
    if (crowded) {
      dots = []
      if (focus) {
        add(focus)
        for (const other of focus.near.keys()) {
          if (dots.length === MAX_DOTS) {break}
          add(other)
        }
      }
    }
    const far = view.k < FAR || crowded
    ctx.clearRect(0, 0, w, h)
    ctx.save()
    ctx.translate(view.x, view.y)
    ctx.scale(view.k, view.k)
    ctx.fillStyle = ctx.strokeStyle = ink.text
    ctx.lineCap = 'round'
    for (const land of islands) {
      const faint = focus && !bright.has(land.id)
      ctx.globalAlpha = opacity * (faint ? 0.02 : 0.042)
      ctx.fill(land.path)
      ctx.globalAlpha = opacity * (hover === land.hit ? 0.5 : faint ? 0.08 : 0.16)
      ctx.lineWidth = (hover === land.hit ? 1.5 : 1) / view.k
      ctx.stroke(land.path)
    }
    if (!crowded) {drawLines(ctx, view, w, h, far, opacity * (focus ? 0.2 : 1))}
    if (far) {
      routes ??= bundleRoutes(scene, arrangement)
      ctx.globalAlpha = opacity * (focus ? 0.12 : 0.5)
      for (const route of routes) {
        ctx.lineWidth = Math.min(10, 1.5 + 1.6 * Math.log2(route.count)) / view.k
        ctx.stroke(route.path)
      }
    }
    if (focus && !crowded) {
      const path = new Path2D()
      for (const edge of focus.near.values()) {if (!far || edge.inner) {trace(path, edge)}}
      ctx.lineWidth = 1.8 / view.k
      ctx.globalAlpha = opacity * 0.85
      ctx.stroke(path)
    }
    ctx.restore()

    const taken = new Taken(), marks = new Taken()
    taken.add([0, 0, scene.by === 'folder' ? 100 : 300, 50])
    for (const dot of dots) {
      ctx.globalAlpha = opacity * (lit(dot.page) ? 1 : 0.2)
      drawDot(ctx, dot, ink, dot.page.node.id === selected)
      const { x, y, r } = dot
      marks.add([x - r, y - r, x + r, y + r])
    }
    const pen = textPen(ctx, widths)
    ctx.lineWidth = 5
    ctx.strokeStyle = ink.paper
    for (const [i, land] of islands.entries()) {
      const spot = title(land, view, w, h, pen, taken, marks, i < SURE_NAMES)
      if (!spot) {continue}
      ctx.globalAlpha = opacity * (focus && !bright.has(land.id) ? 0.35 : 1)
      pen.write(spot.name, spot.x, spot.y, ink.text, 620, 13)
      pen.write(spot.count, spot.countX, spot.y, ink.muted, 450, 12)
      labels.push({ box: spot.box, hit: land.hit })
    }
    if (far && routes) {
      ctx.globalAlpha = opacity * (focus ? 0.3 : 1)
      for (const route of routes) {countLabel(ctx, route, view, taken, marks, pen, ink, w, h)}
    } else {
      ctx.globalAlpha = opacity
      ctx.lineWidth = 4
      const candidates = focus ? dots.filter(dot => lit(dot.page)).sort((a, b) =>
        Number(b.page === focus) - Number(a.page === focus)) : dots
      for (const dot of candidates) {
        const { page } = dot
        const bold = page.connected || page.home === undefined || page === focus
        const weight = bold ? 560 : 450
        const name = page.node.title.length > 30 ? page.node.title.slice(0, 29) + '…' : page.node.title
        const width = pen.measure(name, weight, 12)
        const spot = labelSpot(taken, dot, dot.r, width, w, h, null, marks) ??
          (page === focus && labelSpot(taken, dot, dot.r, width, w, h))
        if (!spot) {continue}
        pen.write(name, spot.x, spot.y, bold ? ink.text : ink.muted, weight, 12)
        labels.push({ box: spot.box, hit: page.hit })
      }
    }
    ctx.globalAlpha = 1
  }

  function hit(x: number, y: number) {
    const label = labels.find(({ box }) => x >= box[0] && y >= box[1] && x <= box[2] && y <= box[3])
    if (label?.hit.kind === 'island') {return label.hit}
    let nearest: Hit | null = null, distance = Infinity
    for (const dot of dots) {
      const d = (dot.x - x) ** 2 + (dot.y - y) ** 2
      if (d < distance && d <= (dot.r + 5) ** 2) {nearest = dot.page.hit; distance = d}
    }
    return nearest ?? label?.hit ?? null
  }

  return { paint, fit, hit, places: arrangement.places }
}
