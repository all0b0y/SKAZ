import type { Point } from './geometry'
import type { View } from './layout'
import type { MapModel } from './mapModel'
import type { Ink } from './sheet'

const WIDTH = 168, HEIGHT = 118, PAD = 8
/** Below this width of the sheet the small map would cover too much of it. */
const ROOM = 620
/** Times closer than the whole map from which the sheet shows only a part. */
const CLOSER = 1.7

/** The whole map in the corner. It is drawn once, and only the frame around the visible part moves. */
export function miniMap(host: HTMLElement, model: MapModel, jump: (to: Point) => void) {
  const { box, large } = model
  const canvas = document.createElement('canvas'), frame = document.createElement('i'), ctx = canvas.getContext('2d')
  const k = Math.min((WIDTH - PAD * 2) / (box.right - box.left), (HEIGHT - PAD * 2) / (box.bottom - box.top))
  const x = (WIDTH - (box.left + box.right) * k) / 2, y = (HEIGHT - (box.top + box.bottom) * k) / 2
  const dpr = Math.min(2, window.devicePixelRatio || 1)
  let colour = ''
  host.hidden = true
  host.append(canvas, frame)

  function draw(text: string) {
    if (!ctx || colour === text) {return}
    colour = text
    canvas.width = WIDTH * dpr
    canvas.height = HEIGHT * dpr
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.fillStyle = text
    ctx.globalAlpha = 0.24
    ctx.beginPath()
    for (const group of large) {
      const r = Math.max(1, group.r * k), left = x + group.x * k, top = y + group.y * k
      ctx.moveTo(left + r, top)
      ctx.arc(left, top, r, 0, Math.PI * 2)
    }
    ctx.fill()
  }

  const abort = new AbortController(), on = { signal: abort.signal }
  const go = (event: PointerEvent) => {
    const at = host.getBoundingClientRect()
    jump({ x: (event.clientX - at.left - x) / k, y: (event.clientY - at.top - y) / k })
  }
  let held = false
  host.addEventListener('pointerdown', event => {
    if (event.button !== 0) {return}
    held = true
    host.setPointerCapture(event.pointerId)
    go(event)
  }, on)
  host.addEventListener('pointermove', event => {if (held) {go(event)}}, on)
  for (const end of ['pointerup', 'pointercancel', 'lostpointercapture'] as const) {host.addEventListener(end, () => {held = false}, on)}

  const needed = (view: View, w: number, h: number) => w >= ROOM && view.k >= model.fit(w, h).k * CLOSER
  return {
    needed,
    show(view: View, w: number, h: number, ink: Ink) {
      const hidden = !needed(view, w, h)
      if (host.hidden !== hidden) {host.hidden = hidden}
      if (hidden) {return}
      draw(ink.text)
      const left = Math.max(0, x - view.x / view.k * k), top = Math.max(0, y - view.y / view.k * k)
      const right = Math.min(WIDTH, x + (w - view.x) / view.k * k), bottom = Math.min(HEIGHT, y + (h - view.y) / view.k * k)
      frame.style.transform = `translate(${left}px, ${top}px)`
      frame.style.width = Math.max(4, right - left) + 'px'
      frame.style.height = Math.max(4, bottom - top) + 'px'
    },
    dispose() {
      abort.abort()
      canvas.width = 0
      host.hidden = true
      host.replaceChildren()
    },
  }
}
