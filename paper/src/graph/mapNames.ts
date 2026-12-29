import type { Hit } from './atlas'
import type { Point } from './geometry'
import { labelSpot, Taken, textPen } from './labels'
import type { Box } from './labels'
import type { View } from './layout'
import { dotRadius, NAMES, spacing } from './mapModel'
import type { AreaShape, GroupCircle, Look, MapModel } from './mapModel'
import type { WideFrame } from './picture'
import type { Ink } from './sheet'

interface Word { text: string; x: number; y: number; tone: 'text' | 'muted' | 'paper'; weight: number; size: number }
/** Words tied to a point of the graph. They keep their size and stay sharp while the sheet moves. */
export interface Name { hit?: Hit; at: Point; words: Array<Word>; box: Box; alpha: number; halo: number; plate?: number }

const LONGEST = 32
const FEW = 14
const COUNT = { tone: 'muted', weight: 450 } as const
/** The controls lie over the sheet in its corners. The bar for selected pages takes a strip at the bottom. */
const TOP = [186, 50] as const, TOP_INSIDE = [380, 50] as const, CORNER = [118, 54] as const, WITH_MAP = [196, 184] as const, LEGEND = [280, 44] as const, BAR = 58
const number = (n: number) => n.toLocaleString('en')

/** What the name under a point of the view belongs to. */
export function nameAt(names: ReadonlyArray<Name>, view: View, px: number, py: number) {
  return names.find(({ at, box, hit }) => {
    const x = px - view.x - at.x * view.k, y = py - view.y - at.y * view.k
    return hit && x >= box[0] && y >= box[1] && x <= box[2] && y <= box[3]
  })?.hit
}

export function mapNames(model: MapModel) {
  const widths = new Map<string, number>()

  /** Chooses the names for this view and the strips around it: folders first, then groups, then pages. None lies on another. */
  function place(ctx: CanvasRenderingContext2D, frame: WideFrame, look: Look, small: boolean): Array<Name> {
    const { view, w, h, padX, padY } = frame, { k } = view, gap = spacing(k), near = gap >= NAMES
    const port = { left: padX, top: padY, right: w - padX, bottom: h - padY }
    const focus = model.focus(look), { page, group, area, dim, bright } = focus
    const names: Array<Name> = [], taken = new Taken()
    const sx = (x: number) => view.x + x * k, sy = (y: number) => view.y + y * k
    const { measure } = textPen(ctx, widths)
    const free = (box: Box) => box[0] >= 0 && box[1] >= 0 && box[2] <= w && box[3] <= h && !taken.has(box)
    function add(at: Point, box: Box, words: Array<Word>, more: Partial<Name>) {
      const x = sx(at.x), y = sy(at.y)
      taken.add(box)
      names.push({ at, alpha: 1, halo: 4, ...more, box: [box[0] - x, box[1] - y, box[2] - x, box[3] - y],
        words: words.map(word => ({ ...word, x: word.x - x, y: word.y - y })) })
    }
    // No name is cut by the edge of the view: it lies inside or waits outside until the sheet moves.
    taken.add([port.left, 0, port.left + 1, h]); taken.add([port.right - 1, 0, port.right, h])
    taken.add([0, port.top, w, port.top + 1]); taken.add([0, port.bottom - 1, w, port.bottom])
    const top = model.whole ? TOP : TOP_INSIDE
    taken.add([port.left, port.top, port.left + top[0], port.top + top[1]])
    const floor = port.bottom - (look.picked.size ? BAR : 0), corner = small ? WITH_MAP : CORNER
    taken.add([port.left, floor, port.right, port.bottom])
    taken.add([port.right - corner[0], floor - corner[1], port.right, port.bottom])
    taken.add([port.left, floor - LEGEND[1], port.left + LEGEND[0], port.bottom])

    const lines = model.whole ? model.folderLines(focus) : []
    function folder(item: AreaShape) {
      const left = sx(item.left), right = sx(item.right), up = sy(item.top), down = sy(item.bottom)
      if (left > w || right < 0 || up > h || down < 0) {return}
      const inside = left < port.right - 30 && right > port.left + 30 && up < port.bottom - 10 && down > port.top + 40
      const count = number(item.pages.length), wide = measure(item.name, 680, 15), full = wide + 8 + measure(count, COUNT.weight, 13)
      // A folder larger than the view keeps its name at the upper edge, over the part that is seen.
      const x = inside ? Math.max(port.left + 8, Math.min(port.right - full - 8, (Math.max(port.left, left) + Math.min(port.right, right) - full) / 2)) : (left + right - full) / 2
      const y = inside ? Math.max(port.top + 24, up - 8) : up - 8
      const linked = !area || area === item || lines.some(line => line.a === item.id || line.b === item.id)
      for (const base of [y, y + 24, y - 22, y + 48, Math.min(port.bottom - 8, down + 18), y + 72]) {
        const box: Box = [x - 6, base - 16, x + full + 6, base + 6]
        if (!free(box)) {continue}
        add(item, box, [{ text: item.name, x, y: base, tone: 'text', weight: 680, size: 15 }, { text: count, x: x + wide + 8, y: base, size: 13, ...COUNT }],
          { hit: { kind: 'area', id: item.id }, alpha: linked ? 1 : 0.35, halo: 5 })
        return
      }
    }

    // Numbers answer a question, so they appear only with it, next to the other folder.
    function counts() {
      for (const { a, count, route } of lines) {
        const text = String(count), wide = measure(text, 640, 12), r = Math.max(11, wide / 2 + 5)
        for (const spot of a === area?.id ? [...route.spots].reverse() : route.spots) {
          const x = sx(spot.x), y = sy(spot.y), box: Box = [x - r - 1, y - r - 1, x + r + 1, y + r + 1]
          if (!free(box)) {continue}
          add(spot, box, [{ text, x: x - wide / 2, y: y + 4, tone: 'paper', weight: 640, size: 12 }], { plate: r })
          break
        }
      }
    }

    function wrap(text: string, weight: number, size: number, room: number, most: number) {
      const rows: Array<string> = []
      for (const word of text.split(/\s+/)) {
        const last = rows.at(-1)
        if (last !== undefined && measure(last + ' ' + word, weight, size) <= room) {rows[rows.length - 1] = last + ' ' + word} else {rows.push(word)}
      }
      return rows.length > most ? [...rows.slice(0, most - 1), rows[most - 1] + '…'] : rows
    }
    /** Inside the group from afar, above it once its pages have names of their own. */
    function theme(item: GroupCircle) {
      const x = sx(item.x), y = sy(item.y), r = item.r * k, asked = !!group && bright.has(item.id)
      if (x + r < 0 || y + r < 0 || x - r > w || y - r > h || (r < 19 && !asked) || (near && dim && !bright.has(item.id))) {return}
      const size = r > 92 ? 15 : r > 46 ? 13 : 12, weight = r > 46 ? 620 : 540, step = size + 3
      const rows = wrap(item.name, weight, size, near ? 320 : Math.max(76, Math.min(230, r * 1.75)), near ? 1 : r > 46 ? 3 : 2)
      const count = number(item.pages.length), countWide = measure(count, COUNT.weight, 12), wide = Math.max(...rows.map(row => measure(row, weight, size)))
      const beside = rows.length === 1, full = beside ? wide + 6 + countWide : wide, height = rows.length * step + (beside ? 0 : 15)
      const seen = x + r > port.left && x - r < port.right && y + r > port.top && y - r < port.bottom
      const left = seen ? Math.max(port.left + 6, Math.min(port.right - full - 6, x - full / 2)) : x - full / 2
      const over = y - r - 4 - step, up = !near ? y - height / 2 : seen ? Math.max(port.top + 34, Math.min(port.bottom - 20, over)) : over
      for (const shift of near ? [0] : asked ? [0, -r - height / 2 - 3, r + height / 2 + 3, -r - height - 8, r + height + 8] : [0, 6, -6, r * 0.4, -r * 0.4]) {
        const from = up + shift, box: Box = [left - 3, from - 1, left + full + 3, from + height + 1]
        if (!free(box)) {continue}
        const words = rows.map((text, i): Word => ({ text, x: beside ? left : left + (full - measure(text, weight, size)) / 2, y: from + size + i * step - 1, tone: 'text', weight, size }))
        add(item, box, [...words, { text: count, x: beside ? left + wide + 6 : left + (full - countWide) / 2, y: beside ? from + size - 1 : from + rows.length * step + 11, size: 12, ...COUNT }],
          { hit: { kind: 'group', id: item.id }, alpha: dim && !bright.has(item.id) ? 0.3 : 1, halo: 4.5 })
        return
      }
    }

    /** The most linked pages, or the chosen page with everything it is linked to. */
    function titles() {
      const seen = model.ranked.flatMap(dot => {
        const x = sx(dot.x), y = sy(dot.y)
        return x < 0 || y < 0 || x > w || y > h ? [] : [{ dot, x, y, r: dotRadius(dot, k) }]
      })
      // Close up a name does not cover another page. From afar the pages would leave no room for any name.
      const pages = k > 0.75 && !page ? new Taken() : undefined
      for (const { x, y, r } of pages ? seen : []) {pages?.add([x - r, y - r, x + r, y + r])}
      const asked = page ? [...seen.filter(({ dot }) => dot === page), ...seen.filter(({ dot }) => page.near.has(dot))]
        : group ? seen.filter(({ dot }) => dot.group === group.id) : seen
      const most = page ? 60 : Math.round(w * h / 9000)
      let written = 0
      for (const { dot, x, y, r } of asked) {
        if (written >= most) {break}
        const { title, id } = dot.node, text = title.length > LONGEST ? title.slice(0, LONGEST - 1) + '…' : title
        const main = dot === page || written < FEW, weight = main ? 600 : 460
        const spot = labelSpot(taken, { x, y }, r, measure(text, weight, 12), w, h, null, pages)
        if (!spot) {continue}
        written += 1
        add(dot, spot.box, [{ text, x: spot.x, y: spot.y, tone: main ? 'text' : 'muted', weight, size: 12 }], { hit: { kind: 'page', id } })
      }
    }

    if (model.whole) {for (const item of [...model.areas.values()].sort((a, b) => b.pages.length - a.pages.length)) {folder(item)}}
    if (area) {counts()}
    const first = group ? [group, ...focus.ties.map(tie => tie.to)] : []
    for (const item of new Set([...first, ...model.large])) {theme(item)}
    if (near || page) {titles()}
    return names
  }

  function write(ctx: CanvasRenderingContext2D, names: ReadonlyArray<Name>, view: View, w: number, h: number, ink: Ink, opacity: number) {
    const pen = textPen(ctx, widths)
    ctx.strokeStyle = ink.paper
    for (const { at, box, words, alpha, halo, plate } of names) {
      const x = view.x + at.x * view.k, y = view.y + at.y * view.k
      if (x + box[2] < 0 || y + box[3] < 0 || x + box[0] > w || y + box[1] > h) {continue}
      ctx.globalAlpha = opacity * alpha
      ctx.lineWidth = halo
      if (plate) {
        ctx.beginPath()
        ctx.arc(x, y, plate, 0, Math.PI * 2)
        ctx.fillStyle = ink.text
        ctx.fill()
      }
      for (const word of words) {pen.write(word.text, x + word.x, y + word.y, ink[word.tone], word.weight, word.size, !plate)}
    }
    ctx.globalAlpha = 1
  }

  return { place, write }
}
