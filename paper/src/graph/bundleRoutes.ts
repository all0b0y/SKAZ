import { boundsOf, centre, cross, distance, inside, outlineOf, overlap } from './geometry'
import type { Ground, Point } from './islands'
import type { Bundle } from './scene'

/** The way a line takes around the folders between its ends, and places for its number, from `a` to `b`. */
export interface BundleRoute { path: Path2D; spots: Array<Point> }
interface Arc { from: Point; control: Point; to: Point }

const mix = (a: Point, b: Point, t = 0.5) => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t })
const at = ({ from, control, to }: Arc, t: number) => mix(mix(from, control, t), mix(control, to, t), t)
const shape = (points: Array<Point>) => ({ points, ...boundsOf(points) })
type Shape = ReturnType<typeof shape>

// Clip against the inward half-planes of the convex outline. Touching its edge is allowed.
function clip(wall: Shape, from: Point, to: Point) {
  if (Math.max(from.x, to.x) < wall.left || Math.min(from.x, to.x) > wall.right ||
      Math.max(from.y, to.y) < wall.top || Math.min(from.y, to.y) > wall.bottom) {return}
  let enter = 0, exit = 1, first = 0, last = 0
  let a = wall.points.at(-1)
  if (!a) {return}
  for (const [i, b] of wall.points.entries()) {
    const start = cross(a, b, from), end = cross(a, b, to)
    if (start <= 1e-6 && end <= 1e-6) {return}
    if (start < 0 && start / (start - end) > enter) {enter = start / (start - end); first = i}
    if (end < 0 && start / (start - end) < exit) {exit = start / (start - end); last = i}
    if (enter >= exit - 1e-8) {return}
    a = b
  }
  return { enter, exit, first, last }
}

// A quadratic stays in its control triangle. Subdivide only where the triangle grazes a wall.
function crosses(wall: Shape, { from, control, to }: Arc, depth = 6): boolean {
  if (Math.max(from.x, control.x, to.x) < wall.left || Math.min(from.x, control.x, to.x) > wall.right ||
      Math.max(from.y, control.y, to.y) < wall.top || Math.min(from.y, control.y, to.y) > wall.bottom) {return false}
  let a = wall.points.at(-1)
  for (const b of wall.points) {
    if (a && cross(a, b, from) <= 0 && cross(a, b, control) <= 0 && cross(a, b, to) <= 0) {return false}
    a = b
  }
  const left = mix(from, control), right = mix(control, to), middle = mix(left, right)
  return !depth || inside(wall.points, middle) ||
    crosses(wall, { from, control: left, to: middle }, depth - 1) ||
    crosses(wall, { from: middle, control: right, to }, depth - 1)
}

function border(wall: Shape, from: Point, to: Point) {
  return mix(from, to, clip(wall, from, to)?.exit ?? 0)
}

function shields(walls: Array<Shape>) {
  // Leave space above the island for its name, without closing narrow passages.
  const used = [...walls]
  for (const [i, wall] of walls.entries()) {
    const x = (wall.left + wall.right) / 2, y = wall.top - 56
    let shield = shape(outlineOf([...wall.points, { x: x - 80, y }, { x: x + 80, y }], 18))
    for (let pad = 16; pad > 0; pad /= 2) {
      if (!used.some(other => other !== wall && other.right >= shield.left &&
          other.left <= shield.right && other.bottom >= shield.top && other.top <= shield.bottom &&
          overlap(other.points, shield.points))) {break}
      if (pad < 0.01) {shield = wall; break}
      shield = shape(outlineOf(wall.points, pad))
    }
    used[i] = shield
  }
  return used
}

// When a single bend cannot thread the islands, walk around each crossed shield in turn.
// The shields are disjoint. A shortcut may skip corners only when the entire chord is clear.
function detour(from: Point, to: Point, shields: Array<Shape>) {
  const hits = shields.flatMap(wall => {
    const cut = clip(wall, from, to)
    return cut ? [{ ...cut, points: wall.points }] : []
  }).sort((a, b) => a.enter - b.enter)
  const path = [from]
  for (const { points, enter, exit, first, last } of hits) {
    const start = mix(from, to, enter), end = mix(from, to, exit)
    const loop = [...points.slice(first), ...points.slice(0, first)]
    const count = (last - first + points.length) % points.length
    const length = (part: Array<Point>) => [...part, end].reduce((sum, p, i) => sum + distance(part[i - 1] ?? start, p), 0)
    const a = loop.slice(0, count), b = loop.slice(count).reverse()
    path.push(start, ...(length(a) < length(b) ? a : b), end)
  }
  path.push(to)
  const result = [from]
  let anchor = from
  for (let i = 1; i < path.length - 1; i++) {
    const corner = path[i], next = path[i + 1]
    if (corner && next && shields.some(wall => clip(wall, anchor, next))) {
      result.push(corner)
      anchor = corner
    }
  }
  result.push(to)
  return result
}

function route(from: Point, to: Point, shields: Array<Shape>, walls: Array<Shape>): Array<Arc> {
  const middle = mix(from, to)
  for (const bend of [0, 0.14, -0.14, 0.28, -0.28, 0.44, -0.44, 0.62, -0.62, 0.8, -0.8]) {
    const control = { x: middle.x - (to.y - from.y) * bend, y: middle.y + (to.x - from.x) * bend }
    const arc = { from, control, to }
    if (!shields.some(wall => crosses(wall, arc))) {return [arc]}
  }
  const points = detour(from, to, shields)
  const arcs: Array<Arc> = []
  let start = from
  for (let i = 1; i < points.length - 1; i++) {
    const control = points[i], next = points[i + 1]
    if (!control || !next) {continue}
    const turn = { from: start, control, to: mix(control, next) }
    for (let tries = 0; walls.some(wall => crosses(wall, turn)); tries++) {
      if (tries >= 12) {turn.from = control; turn.to = control; break}
      turn.from = mix(turn.from, control)
      turn.to = mix(turn.to, control)
    }
    if (turn.from !== start) {arcs.push({ from: start, control: mix(start, turn.from), to: turn.from })}
    if (turn.from !== control) {arcs.push(turn)}
    start = turn.to
  }
  arcs.push({ from: start, control: mix(start, to), to })
  return arcs
}

function draw(arcs: Array<Arc>) {
  const path = new Path2D()
  let length = 0
  const parts = arcs.map((arc, i) => {
    if (!i) {path.moveTo(arc.from.x, arc.from.y)}
    path.quadraticCurveTo(arc.control.x, arc.control.y, arc.to.x, arc.to.y)
    const start = length
    length += distance(arc.from, arc.control) + distance(arc.control, arc.to)
    return { start, end: length, arc }
  })
  const spots = [0.5, 0.42, 0.58, 0.34, 0.66, 0.26, 0.74, 0.18, 0.82].flatMap(t => {
    const along = length * t
    const part = parts.find(p => p.end > along)
    return part ? at(part.arc, (along - part.start) / (part.end - part.start)) : []
  })
  return { path, spots }
}

/** Lines are laid when they are first asked for: a library of forty folders can have hundreds, and shows a few. */
export function bundleRoutes({ outlines }: Ground) {
  const walls = [...outlines.values()].map(shape)
  const index = new Map([...outlines.keys()].map((id, i) => [id, i]))
  const known = new Map<Bundle, BundleRoute | undefined>()
  let around: Array<Shape> | undefined
  function lay(bundle: Bundle) {
    const i = index.get(bundle.a) ?? -1, j = index.get(bundle.b) ?? -1
    const left = walls[i], right = walls[j]
    if (!left || !right) {return}
    around ??= shields(walls)
    const other = (_: Shape, k: number) => k !== i && k !== j
    const a = centre(left.points), b = centre(right.points)
    return draw(route(border(left, a, b), border(right, b, a), around.filter(other), walls.filter(other)))
  }
  return (bundle: Bundle) => {
    if (!known.has(bundle)) {known.set(bundle, lay(bundle))}
    return known.get(bundle)
  }
}
