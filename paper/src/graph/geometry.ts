export interface Point { x: number; y: number }

export function boundsOf(points: ReadonlyArray<Point>) {
  let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity
  for (const { x, y } of points) {
    left = Math.min(left, x)
    right = Math.max(right, x)
    top = Math.min(top, y)
    bottom = Math.max(bottom, y)
  }
  return { left, right, top, bottom }
}

export function centre(points: ReadonlyArray<Point>): Point {
  let x = 0, y = 0
  for (const point of points) {x += point.x; y += point.y}
  return { x: x / points.length, y: y / points.length }
}

export const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y)
export const cross = (o: Point, a: Point, b: Point) => (a.x - o.x) * (b.y - o.y) - (b.x - o.x) * (a.y - o.y)

function half(points: ReadonlyArray<Point>) {
  const result: Array<Point> = []
  for (const point of points) {
    while (result.length >= 2) {
      const a = result.at(-2), b = result.at(-1)
      if (!a || !b || cross(a, b, point) > 1e-6) {break}
      result.pop()
    }
    result.push(point)
  }
  result.pop()
  return result
}

function convex(points: Array<Point>) {
  if (points.length < 3) {return points}
  points.sort((a, b) => a.x - b.x || a.y - b.y)
  return [...half(points), ...half(points.reverse())]
}

// Expand only the outer vertices. The interior points cannot affect the padded hull.
export function outlineOf(points: Array<Point>, pad = 34) {
  const offsets = Array.from({ length: 10 }, (_, i) => ({
    x: pad * Math.cos(i * Math.PI / 5), y: pad * Math.sin(i * Math.PI / 5),
  }))
  return convex(convex([...points]).flatMap(p => offsets.map(d => ({ x: p.x + d.x, y: p.y + d.y }))))
}

function outsideEdge(outline: ReadonlyArray<Point>, test: (a: Point, b: Point) => boolean) {
  let a = outline.at(-1)
  for (const b of outline) {
    if (a && test(a, b)) {return true}
    a = b
  }
  return false
}

export function inside(outline: ReadonlyArray<Point>, point: Point) {
  return !outsideEdge(outline, (a, b) => cross(a, b, point) < 0)
}

function separated(first: ReadonlyArray<Point>, second: ReadonlyArray<Point>) {
  return outsideEdge(first, (a, b) => second.every(p => cross(a, b, p) < 0))
}

export function overlap(first: ReadonlyArray<Point>, second: ReadonlyArray<Point>) {
  return !separated(first, second) && !separated(second, first)
}

/** Search only cells that could meet the query box. */
export class Grid<T extends Point> {
  private rows = new Map<number, Map<number, Array<T>>>()
  constructor(private size: number) {}

  add(point: T) {
    const x = Math.floor(point.x / this.size), y = Math.floor(point.y / this.size)
    let row = this.rows.get(y)
    if (!row) {row = new Map(); this.rows.set(y, row)}
    const cell = row.get(x)
    if (cell) {cell.push(point)}
    else {row.set(x, [point])}
  }

  some(point: Point, radius: number, test: (other: T) => boolean) {
    const right = Math.floor((point.x + radius) / this.size)
    const bottom = Math.floor((point.y + radius) / this.size)
    for (let y = Math.floor((point.y - radius) / this.size); y <= bottom; y++) {
      const row = this.rows.get(y)
      if (!row) {continue}
      for (let x = Math.floor((point.x - radius) / this.size); x <= right; x++) {
        if (row.get(x)?.some(test)) {return true}
      }
    }
    return false
  }
}
