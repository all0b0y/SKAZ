import type { KbGraph } from '../types';
import { createSim, fit, pick, toGraph, zoomAt } from './layout';
import type { Sim, SimNode, View } from './layout';
import { placeLabels } from './labels';
import { startLayout } from './layoutSession';
import type { LayoutSession } from './layoutSession';
import { drawLinks, drawNodes, linkAlpha, nodeScale, Sheet } from './sheet';
import type { Ink } from './sheet';

export type Places = ReadonlyMap<string, { x: number; y: number }>;
export interface GraphOptions {
  ink: () => Ink;
  reduced?: boolean;
  /** Places saved at the last opening, by page id. */
  places?: Places;
  onSelect?: (id: string | null) => void;
  onOpen?: (id: string) => void;
  /** The layout came to rest: save the places. */
  onRest?: (places: Places) => void;
  worker?: () => Worker;
  /** Free space around the fitted graph; the small one beside a wiki page takes less. */
  margin?: number;
}
/** Up to this many pages the graph may arrange itself before the eyes. Above it: a rough cloud, then the picture. */
const LIVE = 300;
/** A still graph with fewer links is cheaper to draw than to keep as a picture. */
const SMALL = 300;
const REST = 140;
const FONT = '"SKAZ Inter", -apple-system, system-ui, sans-serif';

/** Owns the canvas of one graph. No timer and no frame loop while nothing changes. */
export function graphView(canvas: HTMLCanvasElement, graph: KbGraph, options: GraphOptions) {
  const ctx = canvas.getContext('2d');
  const sim: Sim = createSim(graph, 7, options.places);
  const sheet = new Sheet();
  const links = new Map<SimNode, Sim['edges']>();
  const widths = new Map<string, number>();
  const live = sim.nodes.length <= LIVE;
  let session: LayoutSession | null = null;
  let view: View = { x: 0, y: 0, k: 1 };
  let hover: SimNode | null = null; let selected: SimNode | null = null;
  let follow = true; let reveal = false; let w = 0; let h = 0; let frame = 0; let rest = 0; let closed = false;
  let drag: { node: SimNode | null; x: number; y: number; vx: number; vy: number; moved: boolean } | null = null;
  const stats = { frames: 0, last: 0, rasters: 0 };

  for (const l of sim.edges) { for (const n of [l.a, l.b]) { const list = links.get(n); if (list) { list.push(l); } else { links.set(n, [l]); } } }
  const measure = (text: string, strong: boolean) => {
    const key = (strong ? '1' : '0') + text; let v = widths.get(key);
    if (v === undefined && ctx) { ctx.font = `${strong ? 560 : 450} 12.5px ${FONT}`; v = ctx.measureText(text).width; widths.set(key, v); }
    return v ?? 0;
  };

  function draw() {
    if (!ctx || !w || !h) { return; }
    const began = performance.now(); const dpr = Math.min(2, window.devicePixelRatio || 1); const ink = options.ink(); const look = JSON.stringify(ink);
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) { canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr); }
    if (follow) { view = fit(sim, w, h, options.margin ?? 44, options.margin ? 14 : 30); }
    if (reveal && selected) {
      // Found by name, or covered when the card took part of the width: bring the page into view, keep the zoom.
      const x = selected.x * view.k + view.x; const y = selected.y * view.k + view.y; const edge = Math.min(90, w / 5, h / 5);
      if (!follow && (x < edge || y < edge || x > w - edge || y > h - edge)) { view = { ...view, x: view.x + w / 2 - x, y: view.y + h / 2 - y }; }
      reveal = false;
    }
    const focus = hover ?? selected; const scale = nodeScale(view);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const picture = sim.settled && sim.edges.length >= SMALL;
    if (picture) {
      if (!sheet.busy && !sheet.sharp(view, w, h, dpr, sim.geometryVersion, look) && (!rest || sheet.outside(view))) {
        // During a gesture the old picture is stretched until the view rests.
        sheet.start(view, w, h, dpr, sim.geometryVersion, ink); stats.rasters += 1;
      }
      if (sheet.busy) {
        for (let i = sheet.ready ? 1 : 4; i > 0; i -= 1) { sheet.slice(sim, ink); }
        request();
        if (!sheet.ready) { return; } // what is on the canvas stays until the first picture is whole
      }
      ctx.clearRect(0, 0, w, h); sheet.paint(ctx, view, focus ? 0.2 : 1);
    } else {
      ctx.clearRect(0, 0, w, h);
      // While a large graph settles only the pages are drawn: thousands of moving links cost the most and show the least.
      if (sim.settled || live) {
        ctx.globalAlpha = linkAlpha(sim.edges.length) * (focus ? 0.3 : 1); ctx.lineWidth = 1; ctx.strokeStyle = ink.muted;
        drawLinks(ctx, sim.edges, 0, sim.edges.length, view, w, h);
      }
      ctx.globalAlpha = focus ? 0.22 : 1; drawNodes(ctx, sim.paint, 0, sim.paint.length, view, ink, w, h);
    }
    if (focus) {
      const own = links.get(focus) ?? []; const near = [...new Set(own.map((l) => (l.a === focus ? l.b : l.a)))];
      ctx.globalAlpha = 0.9; ctx.lineWidth = 1.4; ctx.strokeStyle = ink.text; drawLinks(ctx, own, 0, own.length, view, w, h);
      ctx.globalAlpha = 1; drawNodes(ctx, near, 0, near.length, view, { ...ink, soft: ink.text }, w, h);
      ctx.beginPath(); ctx.arc(focus.x * view.k + view.x, focus.y * view.k + view.y, Math.max(5, focus.r * scale), 0, Math.PI * 2); ctx.fillStyle = ink.accent; ctx.fill();
    }
    ctx.globalAlpha = 1;
    if (sim.settled || live) {
      ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic'; ctx.lineJoin = 'round'; ctx.lineWidth = 3.5; ctx.strokeStyle = ink.paper;
      for (const l of placeLabels(sim, view, focus, measure, scale, w, h)) {
        const strong = l.node.node.kind === 'concept'; ctx.font = `${strong ? 560 : 450} 12.5px ${FONT}`; ctx.fillStyle = strong ? ink.text : ink.muted;
        ctx.strokeText(l.text, l.x, l.y); ctx.fillText(l.text, l.x, l.y);
      }
    }
    stats.frames += 1; stats.last = performance.now() - began;
  }
  function savePlaces() {
    options.onRest?.(new Map(sim.nodes.map((n) => [n.id, { x: n.x, y: n.y }])));
  }
  function request() {
    if (frame || closed) { return; }
    frame = requestAnimationFrame(() => {
      frame = 0;
      if ((!drag || (drag.node && drag.moved)) && session?.consume() && sim.settled && !drag?.node?.fixed) { savePlaces(); }
      draw();
    });
  }
  function moved() { follow = false; window.clearTimeout(rest); rest = window.setTimeout(() => { rest = 0; request(); }, REST); request(); }
  function point(e: { clientX: number; clientY: number }) { const b = canvas.getBoundingClientRect(); return { x: e.clientX - b.left, y: e.clientY - b.top }; }
  function choose(n: SimNode | null) { selected = n; options.onSelect?.(n?.id ?? null); request(); }
  function release(cancelled: boolean) {
    const d = drag; drag = null; if (!d) { return; }
    if (d.node?.fixed) {
      d.node.fixed = false;
      // A fully restored graph has no worker. Save the manual move on release.
      if (session) { session.drag(d.node, false); } else { savePlaces(); }
    }
    if (!cancelled && !d.moved) { choose(d.node); }
    canvas.style.cursor = hover ? 'pointer' : 'grab'; request();
  }

  const abort = new AbortController(); const on = { signal: abort.signal };
  canvas.addEventListener('pointerdown', (e) => {
    const p = point(e); drag = { node: pick(sim, view, p.x, p.y), x: e.clientX, y: e.clientY, vx: view.x, vy: view.y, moved: false }; canvas.setPointerCapture(e.pointerId);
  }, on);
  canvas.addEventListener('pointermove', (e) => {
    const p = point(e);
    if (!drag) { const n = pick(sim, view, p.x, p.y); if (n !== hover) { hover = n; canvas.style.cursor = n ? 'pointer' : 'grab'; request(); } return; }
    if (Math.abs(e.clientX - drag.x) + Math.abs(e.clientY - drag.y) > 3) { drag.moved = true; }
    if (!drag.moved) { return; }
    // In a small graph a page can be pulled aside. In a large one that would set thousands of pages moving: drag pans.
    if (drag.node && live) {
      const g = toGraph(view, p.x, p.y);
      Object.assign(drag.node, { x: g.x, y: g.y, fixed: true });
      sim.geometryVersion += 1; sim.settled = !session; follow = false;
      session?.drag(drag.node, true); request(); return;
    }
    canvas.style.cursor = 'grabbing'; view = { ...view, x: drag.vx + e.clientX - drag.x, y: drag.vy + e.clientY - drag.y }; moved();
  }, on);
  canvas.addEventListener('pointerup', () => release(false), on);
  canvas.addEventListener('pointercancel', () => release(true), on);
  canvas.addEventListener('pointerleave', () => { if (!drag && hover) { hover = null; request(); } }, on);
  canvas.addEventListener('dblclick', (e) => { const p = point(e); const n = pick(sim, view, p.x, p.y); if (n) { options.onOpen?.(n.id); } }, on);
  canvas.addEventListener('wheel', (e) => {
    if (!e.ctrlKey && !e.metaKey) { return; }
    e.preventDefault(); const p = point(e); view = zoomAt(view, p.x, p.y, Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0015))); moved();
  }, { passive: false, signal: abort.signal });
  const size = new ResizeObserver(() => { const b = canvas.getBoundingClientRect(); if (b.width !== w || b.height !== h) { w = b.width; h = b.height; reveal = true; request(); } });
  size.observe(canvas);

  if (sim.nodes.length > 1 && sim.alpha0 > 0) {
    // Saved places are shown at once and corrected quietly; a first opening of a large wiki shows the cloud twice a second.
    const quiet = !!options.reduced || sim.alpha0 < 1;
    const failed = () => { session = null; sim.settled = true; sim.geometryVersion += 1; request(); };
    try { session = startLayout(sim, quiet, request, failed, live ? 0 : 500, options.worker); } catch { failed(); }
  } else { sim.settled = true; }

  return {
    sim, stats,
    get bytes() { return canvas.width * canvas.height * 4 + sheet.bytes; },
    /** From the search field or the card, not from the canvas: the page under a resting pointer must not stay lit. */
    select(id: string | null) {
      selected = id ? sim.byId.get(id) ?? null : null;
      // Opening the page card resizes the canvas. Keep the current zoom.
      if (selected && w && h) { follow = false; }
      hover = null; reveal = true; request();
    },
    zoom(factor: number) { view = zoomAt(view, w / 2, h / 2, factor); moved(); },
    fit() { follow = true; request(); },
    repaint: request,
    dispose() { closed = true; abort.abort(); size.disconnect(); window.clearTimeout(rest); cancelAnimationFrame(frame); session?.dispose(); sheet.clear(); canvas.width = 0; },
  };
}
