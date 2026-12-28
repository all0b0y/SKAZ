import type { KbGraph } from '../types';
import { attachCamera } from './camera';
import { createSim, fit, pick } from './layout';
import type { Sim, SimNode, View } from './layout';
import { placeLabels, textPen } from './labels';
import { startLayout } from './layoutSession';
import type { LayoutSession } from './layoutSession';
import { drawLinks, drawNodes, linkAlpha, nodeScale, Sheet } from './sheet';
import type { Ink } from './sheet';
import type { Places } from './places';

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

/** Owns the canvas of one graph. No timer and no frame loop while nothing changes. */
export function graphView(canvas: HTMLCanvasElement, graph: KbGraph, options: GraphOptions) {
  const sim: Sim = createSim(graph, 7, options.places);
  const sheet = new Sheet();
  const links = new Map<SimNode, Sim['edges']>();
  const widths = new Map<string, number>();
  const live = sim.nodes.length <= LIVE;
  let session: LayoutSession | null = null;
  let hover: SimNode | null = null; let selected: SimNode | null = null;
  let rest = 0;

  for (const l of sim.edges) { for (const n of [l.a, l.b]) { const list = links.get(n); if (list) { list.push(l); } else { links.set(n, [l]); } } }

  function draw(ctx: CanvasRenderingContext2D, view: View, w: number, h: number, dpr: number) {
    const ink = options.ink(); const look = JSON.stringify(ink);
    const focus = hover ?? selected; const scale = nodeScale(view);
    const picture = sim.settled && sim.edges.length >= SMALL;
    if (picture) {
      if (!sheet.busy && !sheet.sharp(view, w, h, dpr, sim.geometryVersion, look) && (!rest || sheet.outside(view))) {
        // During a gesture the old picture is stretched until the view rests.
        sheet.start(view, w, h, dpr, sim.geometryVersion, ink);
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
      const pen = textPen(ctx, widths);
      const measure = (text: string, strong: boolean) => pen.measure(text, strong ? 560 : 450, 12.5);
      ctx.lineWidth = 3.5; ctx.strokeStyle = ink.paper;
      for (const l of placeLabels(sim, view, focus, measure, scale, w, h)) {
        const strong = l.node.node.kind === 'concept';
        pen.write(l.text, l.x, l.y, strong ? ink.text : ink.muted, strong ? 560 : 450, 12.5);
      }
    }
  }
  function savePlaces() {
    options.onRest?.(new Map(sim.nodes.map((n) => [n.id, { x: n.x, y: n.y }])));
  }
  const camera = attachCamera<SimNode>(canvas, {
    draw, reduced: true,
    fit: (w, h) => fit(sim, w, h, options.margin ?? 44, options.margin ? 14 : 30),
    hit: (view, x, y) => pick(sim, view, x, y),
    onHover: node => { hover = node; },
    onClick: node => { selected = node; options.onSelect?.(node?.id ?? null); },
    onOpen: node => options.onOpen?.(node.id),
    update(dragged) {
      if (!session?.consume()) { return false; }
      if (sim.settled && !dragged?.fixed) { savePlaces(); }
      return true;
    },
    onMove() {
      window.clearTimeout(rest);
      rest = window.setTimeout(() => { rest = 0; request(); }, REST);
    },
    onDrag: live ? (node, point) => {
      Object.assign(node, point, { fixed: true });
      sim.geometryVersion += 1; sim.settled = !session;
      session?.drag(node, true);
    } : undefined,
    onDrop(node) {
      node.fixed = false;
      if (session) { session.drag(node, false); } else { savePlaces(); }
    },
  });
  const request = camera.repaint;

  if (sim.nodes.length > 1 && sim.alpha0 > 0) {
    // Saved places are shown at once and corrected quietly; a first opening of a large wiki shows the cloud twice a second.
    const quiet = !!options.reduced || sim.alpha0 < 1;
    const failed = () => { session = null; sim.settled = true; sim.geometryVersion += 1; request(); };
    try { session = startLayout(sim, quiet, request, failed, live ? 0 : 500, options.worker); } catch { failed(); }
  } else { sim.settled = true; }

  return {
    sim,
    get bytes() { return canvas.width * canvas.height * 4 + sheet.bytes; },
    /** From the search field or the card, not from the canvas: the page under a resting pointer must not stay lit. */
    select(id: string | null) {
      selected = id ? sim.byId.get(id) ?? null : null;
      camera.reveal(selected);
    },
    zoom: camera.zoom,
    fit: camera.fit,
    repaint: request,
    dispose() { camera.dispose(); window.clearTimeout(rest); session?.dispose(); sheet.clear(); },
  };
}
