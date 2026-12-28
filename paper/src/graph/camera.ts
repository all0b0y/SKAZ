import { toGraph, toScreen, zoomAt } from './layout';
import type { View } from './layout';

type Point = { x: number; y: number };
interface Options<Hit> {
  fit: (width: number, height: number) => View;
  draw: (ctx: CanvasRenderingContext2D, view: View, width: number, height: number, dpr: number) => void;
  hit: (view: View, x: number, y: number) => Hit | null;
  onClick?: (hit: Hit | null) => void;
  onHover?: (hit: Hit | null) => void;
  onOpen?: (hit: Hit) => void;
  onDrag?: (hit: Hit, point: Point) => void;
  onDrop?: (hit: Hit) => void;
  onMove?: () => void;
  /** A live layout can publish a new frame before painting, including new bounds. */
  update?: (dragged: Hit | null) => boolean;
  minZoom?: number;
  reduced?: boolean;
}

interface Drag<Hit> {
  pointer: number;
  hit: Hit | null;
  start: Point;
  origin: View;
  moved: boolean;
}

function interpolate(from: View, to: View, t: number, w: number, h: number): View {
  // Interpolate the graph point at the centre to avoid swinging sideways while zooming.
  const k = from.k * (to.k / from.k) ** t;
  const a = toGraph(from, w / 2, h / 2), b = toGraph(to, w / 2, h / 2);
  return { k, x: w / 2 - (a.x + (b.x - a.x) * t) * k, y: h / 2 - (a.y + (b.y - a.y) * t) * k };
}

export function attachCamera<Hit>(canvas: HTMLCanvasElement, options: Options<Hit>) {
  const ctx = canvas.getContext('2d');
  let view: View = { x: 0, y: 0, k: 1 };
  let width = 0, height = 0, frame = 0;
  let follow = true, closed = false;
  let flight: { from: View; to: View; start: number } | null = null;
  let selected: Point | null = null;
  let hover: Hit | null = null;
  let drag: Drag<Hit> | null = null;
  let releaseHit: Hit | null = null, firstClick: Hit | null = null;

  function repaint() {
    if (frame || closed) { return; }
    frame = requestAnimationFrame(() => {
      frame = 0;
      const dragged = drag?.moved && options.onDrag ? drag.hit : null;
      const changed = (!drag || dragged !== null) && options.update?.(dragged);
      if (!ctx || !width || !height || closed) { return; }
      if (changed && follow) { view = options.fit(width, height); }
      if (flight) {
        const t = (performance.now() - flight.start) / 360;
        if (t >= 1) { view = flight.to; flight = null; }
        else { view = interpolate(flight.from, flight.to, 1 - (1 - t) ** 3, width, height); repaint(); }
      }
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const w = Math.round(width * dpr), h = Math.round(height * dpr);
      if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      options.draw(ctx, view, width, height, dpr);
    });
  }

  function move(to: View, animate: boolean) {
    if (animate && !options.reduced && (to.x !== view.x || to.y !== view.y || to.k !== view.k)) {
      flight = { from: view, to, start: performance.now() };
    } else { flight = null; view = to; }
    repaint();
  }
  function fit(animate = true) {
    follow = true;
    if (width && height) { move(options.fit(width, height), animate); }
  }
  function restore(to: View) {
    follow = false;
    move(to, false);
  }
  function setHover(hit: Hit | null) {
    if (hover === hit) { return; }
    hover = hit;
    canvas.style.cursor = hit === null ? 'grab' : 'pointer';
    options.onHover?.(hit);
    repaint();
  }
  function reveal(point: Point | null, animate = true) {
    selected = point;
    setHover(null);
    if (point && width && height) {
      follow = false;
      const { x, y } = toScreen(view, point);
      const edge = Math.min(90, width / 5, height / 5);
      if (x < edge || y < edge || x > width - edge || y > height - edge) {
        move({ k: view.k, x: view.x + width / 2 - x, y: view.y + height / 2 - y }, animate);
      } else { flight = null; }
    }
    repaint();
  }
  function resize() {
    const box = canvas.getBoundingClientRect();
    if (closed || (box.width === width && box.height === height)) { return; }
    width = box.width;
    height = box.height;
    if (follow) { fit(false); } else { reveal(selected, false); }
  }
  function zoom(factor: number, about?: Point) {
    const chosen = selected && toScreen(view, selected);
    const visible = chosen && chosen.x >= 0 && chosen.y >= 0 && chosen.x <= width && chosen.y <= height;
    const { x, y } = about ?? (visible ? chosen : { x: width / 2, y: height / 2 });
    follow = false;
    setHover(null);
    move(zoomAt(view, x, y, factor, options.minZoom), false);
    options.onMove?.();
  }
  function point(event: MouseEvent) {
    const box = canvas.getBoundingClientRect();
    return { x: event.clientX - box.left, y: event.clientY - box.top };
  }
  function release(event: PointerEvent, cancelled: boolean) {
    if (!drag || event.pointerId !== drag.pointer) { return; }
    const { moved, hit } = drag;
    drag = null;
    releaseHit = moved || cancelled ? null : hit;
    if (moved && hit !== null && options.onDrag) { options.onDrop?.(hit); }
    if (!moved && !cancelled) { options.onClick?.(hit); }
    canvas.style.cursor = hover === null ? 'grab' : 'pointer';
    repaint();
  }

  const abort = new AbortController();
  const on = { signal: abort.signal };
  canvas.addEventListener('pointerdown', event => {
    if (drag || event.button !== 0) { return; }
    flight = null;
    const start = point(event);
    drag = { pointer: event.pointerId, hit: options.hit(view, start.x, start.y), start, origin: view, moved: false };
    canvas.setPointerCapture(event.pointerId);
  }, on);
  canvas.addEventListener('pointermove', event => {
    const { x, y } = point(event);
    if (!drag) { setHover(options.hit(view, x, y)); return; }
    if (event.pointerId !== drag.pointer) { return; }
    const dx = x - drag.start.x, dy = y - drag.start.y;
    if (!drag.moved && Math.abs(dx) + Math.abs(dy) <= 3) { return; }
    drag.moved = true;
    follow = false;
    if (drag.hit !== null && options.onDrag) {
      options.onDrag(drag.hit, toGraph(view, x, y));
    } else {
      setHover(null);
      canvas.style.cursor = 'grabbing';
      view = { k: view.k, x: drag.origin.x + dx, y: drag.origin.y + dy };
      options.onMove?.();
    }
    repaint();
  }, on);
  canvas.addEventListener('pointerup', event => release(event, false), on);
  canvas.addEventListener('pointercancel', event => release(event, true), on);
  canvas.addEventListener('lostpointercapture', event => release(event, true), on);
  canvas.addEventListener('pointerleave', () => { if (!drag) { setHover(null); } }, on);
  // Opening a card can move the page out from under the second click.
  canvas.addEventListener('click', event => {
    if (event.detail === 1) { firstClick = releaseHit; }
  }, on);
  canvas.addEventListener('dblclick', event => {
    const { x, y } = point(event);
    const hit = firstClick ?? options.hit(view, x, y);
    firstClick = null;
    if (hit !== null) { options.onOpen?.(hit); }
  }, on);
  canvas.addEventListener('wheel', event => {
    if (!event.ctrlKey && !event.metaKey) { return; }
    event.preventDefault();
    zoom(Math.exp(-event.deltaY * (event.ctrlKey ? 0.01 : 0.0015)), point(event));
  }, { ...on, passive: false });
  const size = new ResizeObserver(resize);
  size.observe(canvas);
  resize();

  return {
    get view() { return view; },
    get width() { return width; },
    get height() { return height; },
    /** The reader has left the fitted view. */
    get moved() { return !follow; },
    zoom, fit, restore, reveal, repaint,
    dispose() {
      closed = true;
      abort.abort();
      size.disconnect();
      cancelAnimationFrame(frame);
      canvas.width = 0;
      canvas.style.cursor = '';
    },
  };
}
