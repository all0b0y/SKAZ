import type { boundsOf } from './geometry'
import type { View } from './layout'
import type { Look } from './mapModel'

type Box = ReturnType<typeof boundsOf>
/** A part of the view on each side of it, drawn ahead for the next moves. */
const AHEAD = 0.2
const MAX_STRETCH = 1.5

export interface Frame { view: View; w: number; h: number }
/** The view with the strips around it, and where the view itself lies in it. */
export interface WideFrame extends Frame { padX: number; padY: number; from: View }

export function widen({ view, w, h }: Frame): WideFrame {
  const padX = Math.round(w * AHEAD), padY = Math.round(h * AHEAD)
  return { view: { k: view.k, x: view.x + padX, y: view.y + padY }, w: w + padX * 2, h: h + padY * 2, padX, padY, from: view }
}

/**
 * The last drawing of the sheet. While the sheet moves, the drawing is shifted and stretched,
 * so a frame costs the same for a hundred pages and for ten thousand.
 */
export class Picture {
  private canvas = document.createElement('canvas')
  private drawn?: WideFrame & { dpr: number; look: Look }

  /** Whether the drawing can stand for this view: exactly, or well enough for a sheet in motion. */
  covers({ view, w, h }: Frame, dpr: number, look: Look, box: Box, moving: boolean) {
    const last = this.drawn
    if (!last || last.dpr !== dpr || last.look !== look) {return false}
    if (!moving) {return last.from.k === view.k && last.from.x === view.x && last.from.y === view.y && last.w - last.padX * 2 === w && last.h - last.padY * 2 === h}
    const stretch = view.k / last.view.k
    if (stretch > MAX_STRETCH || stretch < 1 / MAX_STRETCH) {return false}
    // Nothing is missing where the sheet is empty anyway.
    const left = Math.max(box.left, -view.x / view.k), right = Math.min(box.right, (w - view.x) / view.k)
    const top = Math.max(box.top, -view.y / view.k), bottom = Math.min(box.bottom, (h - view.y) / view.k)
    const slack = 1 / view.k, { x, y, k } = last.view
    return left >= right || top >= bottom || (left >= -x / k - slack && right <= (last.w - x) / k + slack &&
      top >= -y / k - slack && bottom <= (last.h - y) / k + slack)
  }

  draw(frame: WideFrame, dpr: number, look: Look, paint: (ctx: CanvasRenderingContext2D, frame: Frame) => void) {
    const ctx = this.canvas.getContext('2d'), w = Math.ceil(frame.w * dpr), h = Math.ceil(frame.h * dpr)
    if (!ctx) {return}
    if (this.canvas.width !== w || this.canvas.height !== h) {this.canvas.width = w; this.canvas.height = h}
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.globalAlpha = 1
    ctx.clearRect(0, 0, frame.w, frame.h)
    paint(ctx, frame)
    this.drawn = { ...frame, dpr, look }
  }

  show(ctx: CanvasRenderingContext2D, view: View) {
    const last = this.drawn
    if (!last || !this.canvas.width) {return}
    const z = view.k / last.view.k
    ctx.drawImage(this.canvas, view.x - last.view.x * z, view.y - last.view.y * z, this.canvas.width / last.dpr * z, this.canvas.height / last.dpr * z)
  }

  dispose() {
    this.canvas.width = 0
    this.drawn = undefined
  }
}
