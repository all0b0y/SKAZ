import { pagesOf, sameHit } from './atlas'
import type { Atlas, Hit } from './atlas'
import { attachCamera } from './camera'
import type { Point } from './geometry'
import { groundOf, layout, layoutInput, restore } from './islands'
import type { Spots } from './islands'
import { toGraph } from './layout'
import type { View } from './layout'
import { mapModel } from './mapModel'
import type { Look, MapModel } from './mapModel'
import { mapNames, nameAt } from './mapNames'
import type { Name } from './mapNames'
import { paintMap } from './mapPaint'
import { miniMap } from './miniMap'
import { Picture, widen } from './picture'
import type { Ink } from './sheet'

export interface MapOptions {
  ink: () => Ink
  reduced?: boolean
  places?: ReadonlyMap<string, Point>
  /** Where the reader left off. Used only while the places are the same. */
  view?: View
  onSelect?: (hit: Hit | null) => void
  /** Goes to the links of a page. */
  onOpen?: (page: string) => void
  onPick?: (pages: Array<string>) => void
  /** The next drag draws a frame. */
  framing?: () => boolean
  onRest?: (places: ReadonlyMap<string, Point>) => void
  worker?: () => Worker
  /** Room for the small map. */
  small?: HTMLElement
}

/** After this long without movement the sheet is drawn sharp again. */
const REST = 90
/** A card opens beside the sheet and takes a part of it: wait for the new width. */
const CARD = 80
/** A page chosen from farther away than this is brought nearer, or it could not be told from the others. */
const FAR = 0.3, READABLE = 0.55

const makeWorker = () => new Worker(new URL('./islands.worker.ts', import.meta.url), { type: 'module', name: 'SKAZ islands' })
const sameInk = (a: Ink, b: Ink) => a.text === b.text && a.muted === b.muted && a.paper === b.paper && a.accent === b.accent

interface Scene { model: MapModel; names: ReturnType<typeof mapNames>; mini?: ReturnType<typeof miniMap> }

export function mapView(canvas: HTMLCanvasElement, atlas: Atlas, options: MapOptions) {
  const picture = new Picture()
  let scene: Scene | undefined, worker: Worker | undefined, closed = false, arrival = -Infinity
  let look: Look = { selected: null, hover: null, picked: new Set(), ink: options.ink() }
  let written: Array<Name> = [], last: View | undefined, rest = 0
  let frame: { from: Point; to: Point } | undefined
  let later: { act: () => void; timer: number } | undefined

  const change = (part: Partial<Look>) => {look = { ...look, ...part }; camera.repaint()}
  function draw(ctx: CanvasRenderingContext2D, view: View, w: number, h: number, dpr: number) {
    ctx.clearRect(0, 0, w, h)
    if (!scene) {return}
    const { model, names, mini } = scene, progress = options.reduced ? 1 : Math.min(1, (performance.now() - arrival) / 240)
    if (last && (last.x !== view.x || last.y !== view.y || last.k !== view.k)) {
      window.clearTimeout(rest)
      rest = window.setTimeout(() => {rest = 0; camera.repaint()}, REST)
    }
    last = view
    if (!picture.covers({ view, w, h }, dpr, look, model.box, rest !== 0)) {
      const wide = widen({ view, w, h })
      picture.draw(wide, dpr, look, (sheet, all) => paintMap(sheet, all, model, look))
      written = names.place(ctx, wide, look, mini?.needed(view, w, h) ?? false)
    }
    ctx.globalAlpha = 1 - (1 - progress) ** 3
    picture.show(ctx, view)
    names.write(ctx, written, view, w, h, look.ink, ctx.globalAlpha)
    if (frame) {outline(ctx, frame)}
    mini?.show(view, w, h, look.ink)
    if (progress < 1) {camera.repaint()}
  }
  function outline(ctx: CanvasRenderingContext2D, { from, to }: { from: Point; to: Point }) {
    const box = [Math.min(from.x, to.x), Math.min(from.y, to.y), Math.abs(to.x - from.x), Math.abs(to.y - from.y)] as const
    ctx.fillStyle = ctx.strokeStyle = look.ink.accent
    ctx.globalAlpha = 0.08
    ctx.fillRect(...box)
    ctx.globalAlpha = 0.9
    ctx.lineWidth = 1.5
    ctx.strokeRect(...box)
    ctx.globalAlpha = 1
  }

  const hitAt = (view: View, x: number, y: number) => {
    if (!scene) {return null}
    const hit = nameAt(written, view, x, y) ?? scene.model.at(view, x, y)
    return sameHit(hit, look.hover) ? look.hover : hit
  }
  const camera = attachCamera<Hit>(canvas, {
    reduced: options.reduced, roam: true, draw, hit: hitAt,
    minZoom: (): number => Math.min(0.08, (scene?.model.fit(camera.width, camera.height).k ?? 1) * 0.7),
    fit: (w, h) => scene?.model.fit(w, h) ?? { x: 0, y: 0, k: 1 },
    bound(view, w, h) {
      if (!scene) {return view}
      // The middle of the sheet stays on the map.
      const { left, right, top, bottom } = scene.model.box, { k } = view
      return { k, x: Math.min(w / 2 - left * k, Math.max(w / 2 - right * k, view.x)), y: Math.min(h / 2 - top * k, Math.max(h / 2 - bottom * k, view.y)) }
    },
    onHover: hover => change({ hover }),
    onClick(hit) {choose(hit); options.onSelect?.(hit)},
    onOpen: hit => open(hit),
    onEmpty: ({ x, y }) => camera.zoom(2, { x, y }, true),
    onMove: forget,
    onResize() {
      if (later) {soon(later.act)}
      else if (look.selected && camera.moved) {soon(() => uncover(false))}
    },
    grab(from, event) {
      if (!scene || !options.onPick || !(options.framing?.() || event.shiftKey || event.metaKey)) {return null}
      const { model } = scene, view = camera.view, hit = hitAt(view, from.x, from.y)
      forget()
      return (to, end) => {
        const large = Math.hypot(to.x - from.x, to.y - from.y) > 5
        frame = !end && large ? { from, to } : undefined
        camera.repaint()
        if (end !== 'done') {return}
        const pages = large ? model.within(view, from, to) : hit ? pagesOf(atlas, hit) : []
        if (pages.length) {options.onPick?.(pages)}
      }
    },
  })

  function forget() {
    if (later) {window.clearTimeout(later.timer)}
    later = undefined
  }
  /** Never under a hand that already holds the sheet: a frame would take other pages than the ones it shows. */
  function soon(act: () => void) {
    forget()
    later = { act, timer: window.setTimeout(() => {
      later = undefined
      if (!camera.held) {act()}
    }, CARD) }
  }
  function choose(hit: Hit | null) {
    const place = hit && scene?.model.place(hit)
    change({ selected: scene && !place ? null : hit, hover: null })
    camera.hold(place ?? null)
  }
  /** Brings the chosen thing back if the card has covered it or it was not in sight at all. */
  function uncover(nearer: boolean) {
    const hit = look.selected, p = hit && scene?.model.place(hit)
    if (!scene || !hit || !p) {return}
    const view = camera.target, { width: w, height: h } = camera, middle = (k: number) => ({ k, x: w / 2 - p.x * k, y: h / 2 - p.y * k })
    if (hit.kind === 'page') {
      if (nearer && view.k < FAR) {camera.fly(middle(READABLE)); return}
      const x = view.x + p.x * view.k, y = view.y + p.y * view.k
      if (x < 0 || y < 0 || x > w || y > h) {camera.fly(middle(view.k)); return}
      const edge = { x: Math.min(110, w / 4), y: Math.min(80, h / 4) }
      const dx = x < edge.x ? edge.x * 1.5 - x : x > w - edge.x ? w - edge.x * 1.5 - x : 0, dy = y < edge.y ? edge.y * 1.5 - y : y > h - edge.y ? h - edge.y * 1.5 - y : 0
      if (dx || dy) {camera.fly({ k: view.k, x: view.x + dx, y: view.y + dy })}
      return
    }
    const { left, right, top, bottom } = scene.model.region(hit), a = toGraph(view, 60, 60), b = toGraph(view, w - 60, h - 60)
    if (left < b.x && right > a.x && top < b.y && bottom > a.y) {return}
    camera.fly((right - left) * view.k < w && (bottom - top) * view.k < h ? middle(view.k) : scene.model.fit(w, h, hit))
  }
  function select(hit: Hit | null) {
    if (sameHit(hit, look.selected)) {return}
    choose(hit)
    if (hit) {soon(() => uncover(true))} else {forget()}
  }
  const approach = (hit: Hit) => soon(() => {if (scene?.model.place(hit)) {camera.fly(scene.model.fit(camera.width, camera.height, hit))}})
  function open(hit: Hit) {
    if (hit.kind === 'page') {options.onOpen?.(hit.id)} else {approach(hit)}
  }

  const aspect = camera.width && camera.height ? camera.width / camera.height : 1
  const input = layoutInput(atlas, { aspect, prior: options.places })
  function stop() {
    if (!worker) {return}
    worker.onmessage = worker.onerror = worker.onmessageerror = null
    worker.terminate()
    worker = undefined
  }
  function jump({ x, y }: Point) {
    const { k } = camera.view
    forget()
    camera.restore({ k, x: camera.width / 2 - x * k, y: camera.height / 2 - y * k })
  }
  function show(spots: Spots, restored: boolean) {
    if (closed || scene) {return}
    stop()
    const ground = groundOf(atlas, spots), model = mapModel(atlas, ground)
    scene = { model, names: mapNames(model), mini: options.small && atlas.graph.nodes.length ? miniMap(options.small, model, jump) : undefined }
    if (restored && options.view) {camera.restore(options.view)}
    else {
      arrival = performance.now()
      camera.fit(false)
    }
    if (look.selected) {
      choose(look.selected)
      soon(() => uncover(true))
    }
    if (!restored) {options.onRest?.(ground.places)}
  }
  const saved = restore(input)
  if (saved) {show(saved, true)}
  else {
    const fallback = () => {
      if (closed || scene) {return}
      stop()
      show(layout(input), false)
    }
    try {
      worker = (options.worker ?? makeWorker)()
      worker.onmessage = ({ data }: MessageEvent<Spots>) => show(data, false)
      worker.onerror = worker.onmessageerror = fallback
      worker.postMessage(input)
    } catch {fallback()}
  }
  return {
    get camera() {return camera.view},
    get moved() {return camera.moved},
    select, approach, open,
    pick: (picked: ReadonlySet<string>) => change({ picked }),
    zoom: (factor: number) => camera.zoom(factor, undefined, true),
    fit() {forget(); camera.fit()},
    toward: (hit: Hit | null, dx: number, dy: number) => scene?.model.toward(hit, dx, dy) ?? null,
    repaint() {
      const ink = options.ink()
      if (sameInk(ink, look.ink)) {camera.repaint()} else {change({ ink })}
    },
    dispose() {
      closed = true
      stop()
      forget()
      window.clearTimeout(rest)
      camera.dispose()
      picture.dispose()
      scene?.mini?.dispose()
      scene = undefined
    },
  }
}
