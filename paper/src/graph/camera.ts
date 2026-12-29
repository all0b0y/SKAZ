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
  /** Two clicks where nothing is. */
  onEmpty?: (point: Point) => void;
  /** The room for the sheet has changed. Without it the camera itself keeps the chosen point in view. */
  onResize?: () => void;
  /** Takes the pointer before the sheet does, a frame for example, and follows it until it is released. */
  grab?: (start: Point, event: PointerEvent) => ((to: Point, end?: 'done' | 'cancelled') => void) | null;
  /** Keeps the sheet from being moved out of sight. */
  bound?: (view: View, width: number, height: number) => View;
  /** Two fingers move the sheet, the wheel of a mouse zooms it, and a thrown sheet glides on. */
  roam?: boolean;
  /** A live layout can publish a new frame before painting, including new bounds. */
  update?: (dragged: Hit | null) => boolean;
  minZoom?: number | (() => number);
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

/** A trackpad reports three wheel units for each pixel, the wheel of a mouse does not. */
function fromMouse(event: WheelEvent) {
  const units = 'wheelDeltaY' in event && typeof event.wheelDeltaY === 'number' ? event.wheelDeltaY : 0;
  return event.deltaMode === WheelEvent.DOM_DELTA_LINE || (units !== 0 && !event.deltaX && Math.abs(units + event.deltaY * 3) > 1);
}

const FLIGHT = 360, GLIDE = 700;

export function attachCamera<Hit>(canvas: HTMLCanvasElement, options: Options<Hit>) {
  const ctx = canvas.getContext('2d');
  let view: View = { x: 0, y: 0, k: 1 };
  let width = 0, height = 0, frame = 0;
  let follow = true, closed = false;
  let flight: { from: View; to: View; start: number; ms: number } | null = null;
  let selected: Point | null = null;
  let hover: Hit | null = null;
  let drag: Drag<Hit> | null = null;
  let releaseHit: Hit | null = null, firstClick: Hit | null = null;
  let grabbed: { pointer: number; follow: (to: Point, end?: 'done' | 'cancelled') => void } | null = null;
  let track: Array<Point & { time: number }> = [];
  const zoomed = (from: View, x: number, y: number, factor: number) =>
    zoomAt(from, x, y, factor, typeof options.minZoom === 'function' ? options.minZoom() : options.minZoom);
  const bounded = (to: View) => options.bound && width && height ? options.bound(to, width, height) : to;

  function repaint() {
    if (frame || closed) { return; }
    frame = requestAnimationFrame(() => {
      frame = 0;
      const dragged = drag?.moved && options.onDrag ? drag.hit : null;
      const changed = (!drag || dragged !== null) && options.update?.(dragged);
      if (!ctx || !width || !height || closed) { return; }
      if (changed && follow) { view = options.fit(width, height); }
      if (flight) {
        const t = (performance.now() - flight.start) / flight.ms;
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

  function move(next: View, animate: boolean, ms = FLIGHT) {
    const to = bounded(next);
    if (animate && !options.reduced && (to.x !== view.x || to.y !== view.y || to.k !== view.k)) {
      flight = { from: view, to, start: performance.now(), ms };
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
  function fly(to: View) {
    follow = false;
    setHover(null);
    move(to, true);
  }
  /** Buttons zoom about this point while it is in view. The sheet stays where it is. */
  function hold(point: Point | null) {
    selected = point;
    if (point) { follow = false; }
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
    if (follow) { fit(false); } else if (options.onResize) { move(flight?.to ?? view, false); } else { reveal(selected, false); }
    options.onResize?.();
  }
  function zoom(factor: number, about?: Point, animate = false) {
    // Quick presses of a button add up: each starts where the previous one leads.
    const from = animate ? flight?.to ?? view : view;
    const chosen = selected && toScreen(from, selected);
    const visible = chosen && chosen.x >= 0 && chosen.y >= 0 && chosen.x <= width && chosen.y <= height;
    const { x, y } = about ?? (visible ? chosen : { x: width / 2, y: height / 2 });
    follow = false;
    setHover(null);
    move(zoomed(from, x, y, factor), animate);
    options.onMove?.();
  }
  function point(event: MouseEvent) {
    const box = canvas.getBoundingClientRect();
    return { x: event.clientX - box.left, y: event.clientY - box.top };
  }
  function glide() {
    const now = performance.now(), recent = track.filter(({ time }) => now - time < 90), first = recent[0], last = recent.at(-1);
    if (!first || !last || last.time - first.time < 8 || now - last.time > 50) { return; }
    const ms = last.time - first.time, speed = { x: (last.x - first.x) / ms, y: (last.y - first.y) / ms };
    const fast = Math.hypot(speed.x, speed.y);
    if (fast < 0.25) { return; }
    // The easing starts three times as fast as its average, so the sheet leaves the hand at the same speed.
    const reach = GLIDE / 3 * Math.min(1, 3 / fast);
    move({ k: view.k, x: view.x + speed.x * reach, y: view.y + speed.y * reach }, true, GLIDE);
  }
  function release(event: PointerEvent, cancelled: boolean) {
    if (grabbed && event.pointerId === grabbed.pointer) {
      const { follow: end } = grabbed;
      grabbed = null;
      end(point(event), cancelled ? 'cancelled' : 'done');
      return;
    }
    if (!drag || event.pointerId !== drag.pointer) { return; }
    const { moved, hit } = drag;
    drag = null;
    releaseHit = moved || cancelled ? null : hit;
    if (moved && hit !== null && options.onDrag) { options.onDrop?.(hit); }
    else if (moved && !cancelled && options.roam && !options.reduced) { glide(); }
    if (!moved && !cancelled) { options.onClick?.(hit); }
    canvas.style.cursor = hover === null ? 'grab' : 'pointer';
    repaint();
  }

  const abort = new AbortController();
  const on = { signal: abort.signal };
  canvas.addEventListener('pointerdown', event => {
    if (drag || grabbed || event.button !== 0) { return; }
    flight = null;
    const start = point(event), taken = options.grab?.(start, event);
    if (taken) {
      grabbed = { pointer: event.pointerId, follow: taken };
      releaseHit = null;
      setHover(null);
      canvas.setPointerCapture(event.pointerId);
      return;
    }
    track = [{ ...start, time: performance.now() }];
    drag = { pointer: event.pointerId, hit: options.hit(view, start.x, start.y), start, origin: view, moved: false };
    canvas.setPointerCapture(event.pointerId);
  }, on);
  canvas.addEventListener('pointermove', event => {
    const { x, y } = point(event);
    if (grabbed) { if (event.pointerId === grabbed.pointer) { grabbed.follow({ x, y }); } return; }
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
      track = [...track.slice(-7), { x, y, time: performance.now() }];
      view = bounded({ k: view.k, x: drag.origin.x + dx, y: drag.origin.y + dy });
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
    if (event.shiftKey || event.metaKey) { return; }
    const { x, y } = point(event);
    const hit = firstClick ?? options.hit(view, x, y);
    firstClick = null;
    if (hit !== null) { options.onOpen?.(hit); } else { options.onEmpty?.({ x, y }); }
  }, on);
  canvas.addEventListener('wheel', event => {
    const pinch = event.ctrlKey || event.metaKey;
    if (!pinch && !options.roam) { return; }
    event.preventDefault();
    if (pinch) { zoom(Math.exp(-event.deltaY * (event.ctrlKey ? 0.01 : 0.0015)), point(event)); }
    else if (fromMouse(event)) {
      const pixels = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? event.deltaY * 16 : event.deltaY;
      zoom(Math.exp(-Math.max(-60, Math.min(60, pixels)) * 0.004), point(event));
    } else {
      follow = false;
      setHover(null);
      move({ k: view.k, x: view.x - event.deltaX, y: view.y - event.deltaY }, false);
      options.onMove?.();
    }
  }, { ...on, passive: false });
  const size = new ResizeObserver(resize);
  size.observe(canvas);
  resize();

  return {
    get view() { return view; },
    /** Where a flight leads, or the view itself at rest. */
    get target() { return flight?.to ?? view; },
    get width() { return width; },
    get height() { return height; },
    /** A finger is down on the sheet. */
    get held() { return drag !== null || grabbed !== null; },
    /** The reader has left the fitted view. */
    get moved() { return !follow; },
    zoom, fit, fly, hold, restore, reveal, repaint,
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
