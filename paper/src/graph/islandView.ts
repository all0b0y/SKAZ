import { attachCamera } from './camera'
import { layout, layoutInput, restore, unpack } from './islands'
import type { LayoutResult, Point } from './islands'
import { islandSheet } from './islandSheet'
import type { Hit } from './islandSheet'
import type { View } from './layout'
import type { Scene } from './scene'
import type { Ink } from './sheet'

export { FAR } from './islandSheet'

export interface IslandOptions {
  ink: () => Ink
  reduced?: boolean
  places?: ReadonlyMap<string, Point>
  /** Where the reader left off. Used only while the places are the same. */
  view?: View
  onSelect?: (id: string | null) => void
  onOpen?: (id: string) => void
  onIsland?: (id: string) => void
  onRest?: (places: ReadonlyMap<string, Point>) => void
  worker?: () => Worker
}

const makeWorker = () => new Worker(new URL('./islands.worker.ts', import.meta.url), { type: 'module', name: 'SKAZ islands' })

export function islandView(canvas: HTMLCanvasElement, scene: Scene, options: IslandOptions) {
  const order = [...scene.graph.nodes].sort((a, b) => b.degree - a.degree).map(node => node.id)
  let sheet: ReturnType<typeof islandSheet> | undefined
  let selected: string | null = null, hover: Hit | null = null
  let worker: Worker | undefined, closed = false, arrival = -Infinity

  function select(id: string | null) {
    selected = id !== null && (!sheet || sheet.places.has(id)) ? id : null
    camera.reveal(selected === null ? null : sheet?.places.get(selected) ?? null)
  }
  const camera = attachCamera<Hit>(canvas, {
    reduced: options.reduced,
    minZoom: 0.001,
    fit: (w, h) => sheet?.fit(w, h) ?? { x: 0, y: 0, k: 1 },
    draw(ctx, view, w, h) {
      if (!sheet) {return}
      const progress = options.reduced ? 1 : Math.min(1, (performance.now() - arrival) / 240)
      sheet.paint(ctx, view, w, h, options.ink(), selected, hover, 1 - (1 - progress) ** 3)
      if (progress < 1) {camera.repaint()}
    },
    hit: (_, x, y) => sheet?.hit(x, y) ?? null,
    onHover: hit => {hover = hit},
    onClick(hit) {
      if (hit?.kind === 'island') {options.onIsland?.(hit.id); return}
      select(hit?.id ?? null)
      options.onSelect?.(selected)
    },
    onOpen: hit => {if (hit.kind === 'page') {options.onOpen?.(hit.id)}},
  })

  const aspect = camera.width && camera.height ? camera.width / camera.height : 1
  const input = layoutInput(scene, { aspect, prior: options.places })
  function stop() {
    if (!worker) {return}
    worker.onmessage = worker.onerror = worker.onmessageerror = null
    worker.terminate()
    worker = undefined
  }
  function show(result: LayoutResult, restored: boolean) {
    if (closed || sheet) {return}
    stop()
    const arrangement = unpack(scene, result)
    sheet = islandSheet(scene, arrangement)
    if (restored && options.view) {camera.restore(options.view)}
    else {
      arrival = performance.now()
      camera.fit(false)
    }
    if (selected !== null) {select(selected)}
    if (!restored) {options.onRest?.(arrangement.places)}
  }
  const saved = restore(input)
  if (saved) {show(saved, true)}
  else {
    const fallback = () => {
      if (closed || sheet) {return}
      stop()
      show(layout(input), false)
    }
    try {
      worker = (options.worker ?? makeWorker)()
      worker.onmessage = ({ data }: MessageEvent<LayoutResult>) => show(data, false)
      worker.onerror = worker.onmessageerror = fallback
      worker.postMessage(input)
    } catch {fallback()}
  }
  return {
    get camera() {return camera.view},
    get moved() {return camera.moved},
    order, select, zoom: camera.zoom, fit: camera.fit, repaint: camera.repaint,
    dispose() {
      closed = true
      stop()
      camera.dispose()
      sheet = undefined
    },
  }
}
