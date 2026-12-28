import type { LineKind } from './data'
import type { Point } from './geometry'
import type { View } from './layout'

export interface PageLine {
  a: Point
  b: Point
  kind: LineKind
  inner: boolean
}

export function trace(path: Path2D, { a, b, kind }: PageLine) {
  path.moveTo(a.x, a.y)
  if (kind === 'connection') {
    const bend = a.x > b.x ? 0.13 : -0.13
    path.quadraticCurveTo((a.x + b.x) / 2 - (b.y - a.y) * bend, (a.y + b.y) / 2 + (b.x - a.x) * bend, b.x, b.y)
  } else {path.lineTo(b.x, b.y)}
}

// Cache geometry slightly beyond the viewport. A short pan reuses the paths, and
// zooming into a large library does not ask the canvas to stroke every distant line.
export function pageLines(links: Array<PageLine>) {
  function build(x: number, y: number, w: number, h: number, far: boolean) {
    const left = x - w / 4, top = y - h / 4, right = x + w * 1.25, bottom = y + h * 1.25
    const paths = { auto: new Path2D(), text: new Path2D(), connection: new Path2D() }
    for (const line of links) {
      if (far && !line.inner) {continue}
      const { a, b, kind } = line
      const dx = kind === 'connection' ? Math.abs(a.y - b.y) * 0.13 : 0
      const dy = kind === 'connection' ? Math.abs(a.x - b.x) * 0.13 : 0
      if (Math.max(a.x, b.x) + dx < left || Math.min(a.x, b.x) - dx > right ||
          Math.max(a.y, b.y) + dy < top || Math.min(a.y, b.y) - dy > bottom) {continue}
      trace(paths[kind], line)
    }
    return { left, top, right, bottom, paths, far }
  }
  let cache: ReturnType<typeof build> | undefined
  return (ctx: CanvasRenderingContext2D, view: View, width: number, height: number, far: boolean, alpha: number) => {
    const x = -view.x / view.k, y = -view.y / view.k, w = width / view.k, h = height / view.k
    if (!cache || far !== cache.far || x < cache.left || y < cache.top || x + w > cache.right ||
      y + h > cache.bottom || cache.right - cache.left > w * 3) {
      cache = build(x, y, w, h, far)
    }
    for (const kind of ['auto', 'text', 'connection'] as const) {
      const strength = kind === 'connection' ? 0.62 : kind === 'auto' ? 0.13 : far ? 0.1 : 0.2
      ctx.lineWidth = (kind === 'connection' ? 1.6 : 1) / view.k
      ctx.globalAlpha = alpha * strength
      ctx.stroke(cache.paths[kind])
    }
  }
}
