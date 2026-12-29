import { DOTS, dotRadius, ease, LINES, spacing } from './mapModel'
import type { Focus, Look, MapModel, PageDot } from './mapModel'
import type { Frame } from './picture'

const FULL = Math.PI * 2

/** Everything on the sheet except the names, which are written over it. */
export function paintMap(ctx: CanvasRenderingContext2D, { view, w, h }: Frame, model: MapModel, look: Look) {
  const { k } = view, gap = spacing(k), { ink, picked } = look, focus = model.focus(look)
  const sx = (x: number) => view.x + x * k, sy = (y: number) => view.y + y * k
  const outside = (left: number, top: number, right: number, bottom: number) => right < 0 || bottom < 0 || left > w || top > h

  function folders({ area: chosen, dim }: Focus) {
    ctx.save()
    ctx.translate(view.x, view.y)
    ctx.scale(k, k)
    ctx.fillStyle = ctx.strokeStyle = ink.text
    for (const area of model.areas.values()) {
      const on = chosen === area
      ctx.globalAlpha = on ? 0.05 : 0.028
      ctx.fill(area.path)
      ctx.globalAlpha = on ? 0.5 : 0.14
      ctx.lineWidth = (on ? 1.5 : 1) / k
      ctx.stroke(area.path)
    }
    // At rest the lines between folders give way to single pages.
    const strength = chosen ? 0.6 : dim ? 0 : 0.22 * (1 - ease(gap, 20, 30))
    if (strength) {
      ctx.globalAlpha = strength
      for (const line of model.folderLines(focus)) {
        ctx.lineWidth = line.width / k
        ctx.stroke(line.route.path)
      }
    }
    ctx.restore()
  }

  function groups({ group: chosen, bright, dim }: Focus) {
    const calm = 0.03 + 0.03 * (1 - ease(gap, 14, 34))
    ctx.fillStyle = ctx.strokeStyle = ink.text
    for (const group of model.large) {
      const x = sx(group.x), y = sy(group.y), r = group.r * k, on = chosen === group, lit = bright.has(group.id)
      if (outside(x - r, y - r, x + r, y + r)) {continue}
      ctx.beginPath()
      ctx.arc(x, y, r, 0, FULL)
      ctx.globalAlpha = on ? 0.12 : lit ? 0.085 : dim ? 0.02 : calm
      ctx.fill()
      if (on || (chosen && lit)) {
        ctx.globalAlpha = on ? 0.9 : 0.4
        ctx.lineWidth = on ? 1.8 : 1
        ctx.stroke()
      }
    }
  }

  function ties({ group, ties: list }: Focus) {
    if (!group) {return}
    const most = list[0]?.count ?? 1
    ctx.globalAlpha = 0.55
    for (const { to, count } of list) {
      const dx = to.x - group.x, dy = to.y - group.y, d = Math.hypot(dx, dy) || 1
      const a = { x: group.x + dx / d * group.r, y: group.y + dy / d * group.r }, b = { x: to.x - dx / d * to.r, y: to.y - dy / d * to.r }
      const bend = dx > 0 ? -0.12 : 0.12
      ctx.beginPath()
      ctx.moveTo(sx(a.x), sy(a.y))
      ctx.quadraticCurveTo(sx((a.x + b.x) / 2 - (b.y - a.y) * bend), sy((a.y + b.y) / 2 + (b.x - a.x) * bend), sx(b.x), sy(b.y))
      ctx.lineWidth = 1 + 4 * Math.sqrt(count / most)
      ctx.stroke()
    }
  }

  function links({ page, group }: Focus) {
    ctx.beginPath()
    if (page) {
      for (const other of page.near) {
        const ax = sx(page.x), ay = sy(page.y), bx = sx(other.x), by = sy(other.y), bend = ax > bx ? 0.1 : -0.1
        ctx.moveTo(ax, ay)
        ctx.quadraticCurveTo((ax + bx) / 2 - (by - ay) * bend, (ay + by) / 2 + (bx - ax) * bend, bx, by)
      }
      ctx.globalAlpha = 0.5
      ctx.lineWidth = 1.3
    } else {
      // Lines inside a group mean something only when single pages can be told apart.
      const strength = ease(gap, LINES, LINES + 10)
      if (!strength) {return}
      for (const [a, b] of model.inner) {
        if (group && a.group !== group.id) {continue}
        const ax = sx(a.x), ay = sy(a.y), bx = sx(b.x), by = sy(b.y)
        if (outside(Math.min(ax, bx), Math.min(ay, by), Math.max(ax, bx), Math.max(ay, by))) {continue}
        ctx.moveTo(ax, ay)
        ctx.lineTo(bx, by)
      }
      ctx.globalAlpha = 0.16 * strength
      ctx.lineWidth = 1
    }
    ctx.stroke()
  }

  function dot(page: PageDot, { page: chosen, group, dim }: Focus) {
    const x = sx(page.x), y = sy(page.y)
    if (outside(x - 9, y - 9, x + 9, y + 9)) {return}
    const near = !!chosen && (page === chosen || page.near.has(chosen)), own = picked.has(page.node.id), tiny = gap < DOTS
    const strong = !dim || near || (!!group && page.group === group.id)
    const r = Math.max(near || own ? 2.6 : 0, dotRadius(page, k))
    ctx.globalAlpha = near || own ? 1 : strong ? 0.36 + 0.5 * ease(gap, 8, 24) : 0.12 + 0.06 * ease(gap, 8, 24)
    ctx.fillStyle = ctx.strokeStyle = page === chosen || own ? ink.accent : ink.text
    ctx.beginPath()
    ctx.arc(x, y, r, 0, FULL)
    if (page.node.kind !== 'concept' && !tiny) {
      ctx.lineWidth = 1.4
      ctx.stroke()
      ctx.fillStyle = ink.paper
    }
    ctx.fill()
    // A ring around the dot: a page of two folders, and the chosen page.
    if (page.group === undefined && gap > 6) {ring(x, y, r + (tiny ? 1.2 : 2.6), tiny ? 0.7 : 1.2)}
    if (page === chosen) {ring(x, y, r + 5, 1.8)}
  }
  function ring(x: number, y: number, r: number, width: number) {
    ctx.beginPath()
    ctx.arc(x, y, r, 0, FULL)
    ctx.lineWidth = width
    ctx.stroke()
  }

  ctx.lineCap = 'round'
  if (model.whole) {folders(focus)}
  groups(focus)
  ctx.strokeStyle = ink.text
  ties(focus)
  links(focus)
  for (const page of model.ranked) {dot(page, focus)}
  ctx.globalAlpha = 1
}
