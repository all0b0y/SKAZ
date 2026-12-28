import type { Sim, SimNode, View } from './layout';

export interface Ink { text: string; muted: string; /** Pages of a crowd that are not among the best linked. */ soft: string; paper: string; accent: string }

/** A circle for a concept, a ring for a note, a folder overview or an analysis. */
export function drawNodes(ctx: CanvasRenderingContext2D, nodes: ReadonlyArray<SimNode>, start: number, end: number, view: View, ink: Ink, w: number, h: number) {
  const scale = nodeScale(view);
  for (let i = start; i < end; i += 1) {
    const n = nodes[i]; if (!n) { continue; }
    const x = n.x * view.k + view.x; const y = n.y * view.k + view.y; const r = Math.max(1, n.r * scale);
    if (x < -r || y < -r || x > w + r || y > h + r) { continue; }
    const full = n.node.kind === 'concept';
    ctx.beginPath(); ctx.arc(x, y, full ? r : Math.max(0.8, r - 0.8), 0, Math.PI * 2);
    ctx.fillStyle = full ? (n.major ? ink.text : ink.soft) : ink.paper; ctx.fill();
    if (!full) { ctx.lineWidth = Math.min(1.6, 0.5 + r / 4); ctx.strokeStyle = n.major ? ink.muted : ink.soft; ctx.stroke(); }
  }
}
/** Below 1 pages shrink a little faster than distances: a crowd opens up instead of closing into a blot. */
export const nodeScale = ({ k }: View) => (k < 1 ? k ** 1.35 : Math.min(k, 1.6));

/** Rejected only when both ends are outside on the same side: a line that crosses the view stays. */
export function drawLinks(ctx: CanvasRenderingContext2D, links: Sim['edges'], start: number, end: number, view: View, w: number, h: number) {
  let path = new Path2D(); let count = 0;
  for (let i = start; i < end; i += 1) {
    const l = links[i]; if (!l) { continue; }
    const x = l.a.x * view.k + view.x; const y = l.a.y * view.k + view.y; const u = l.b.x * view.k + view.x; const v = l.b.y * view.k + view.y;
    if ((x < -2 && u < -2) || (y < -2 && v < -2) || (x > w + 2 && u > w + 2) || (y > h + 2 && v > h + 2)) { continue; }
    path.moveTo(x, y); path.lineTo(u, v); count += 1;
    if (count === 96) { ctx.stroke(path); path = new Path2D(); count = 0; }
  }
  if (count) { ctx.stroke(path); }
}

interface Raster { canvas: HTMLCanvasElement; view: View; w: number; h: number; dpr: number; version: number; ink: string }
interface Job extends Raster { ctx: CanvasRenderingContext2D; link: number; node: number }
const PAD = 96;
const LINKS = 1500;
const NODES = 1000;

/**
 * The whole resting graph as one picture a little larger than the view. Hover, selection and panning
 * draw this picture plus the few lit pages, so their cost does not depend on the size of the wiki.
 * While zooming the same picture is stretched; a sharp one is made in slices after the view rests.
 */
export class Sheet {
  private front: Raster | null = null;
  private job: Job | null = null;

  get ready() { return this.front !== null; }
  get busy() { return this.job !== null; }
  get bytes() { return [this.front, this.job].reduce((n, r) => n + (r ? r.canvas.width * r.canvas.height * 4 : 0), 0); }

  /** False when there is nothing to show yet. */
  paint(ctx: CanvasRenderingContext2D, view: View, alpha: number): boolean {
    const f = this.front; if (!f) { return false; }
    const z = view.k / f.view.k;
    ctx.globalAlpha = alpha;
    ctx.drawImage(f.canvas, view.x - (f.view.x + PAD) * z, view.y - (f.view.y + PAD) * z, (f.w + PAD * 2) * z, (f.h + PAD * 2) * z);
    ctx.globalAlpha = 1;
    return true;
  }
  sharp(view: View, w: number, h: number, dpr: number, version: number, ink: string) {
    const f = this.front;
    return !!f && f.view.k === view.k && f.w === w && f.h === h && f.dpr === dpr && f.version === version && f.ink === ink
      && Math.abs(view.x - f.view.x) <= PAD && Math.abs(view.y - f.view.y) <= PAD;
  }
  /** Panned past the margin of the picture: a blank strip would show. */
  outside(view: View) { const f = this.front; return !!f && f.view.k === view.k && (Math.abs(view.x - f.view.x) > PAD || Math.abs(view.y - f.view.y) > PAD); }
  start(view: View, w: number, h: number, dpr: number, version: number, ink: Ink) {
    if (this.job) { this.job.canvas.width = 0; }
    const canvas = document.createElement('canvas');
    canvas.width = Math.ceil((w + PAD * 2) * dpr); canvas.height = Math.ceil((h + PAD * 2) * dpr);
    const ctx = canvas.getContext('2d'); if (!ctx) { this.job = null; return; }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.job = { canvas, ctx, view, w, h, dpr, version, ink: JSON.stringify(ink), link: 0, node: 0 };
  }
  /** One slice per frame: links first, pages over them. True when the new picture has replaced the old one. */
  slice(sim: Sim, ink: Ink): boolean {
    const j = this.job; if (!j) { return false; }
    const view = { x: j.view.x + PAD, y: j.view.y + PAD, k: j.view.k }; const w = j.w + PAD * 2; const h = j.h + PAD * 2;
    if (j.link < sim.edges.length) {
      j.ctx.globalAlpha = linkAlpha(sim.edges.length); j.ctx.lineWidth = 1; j.ctx.strokeStyle = ink.muted;
      drawLinks(j.ctx, sim.edges, j.link, j.link + LINKS, view, w, h); j.link += LINKS; return false;
    }
    j.ctx.globalAlpha = 1; drawNodes(j.ctx, sim.paint, j.node, j.node + NODES, view, ink, w, h); j.node += NODES;
    if (j.node < sim.nodes.length) { return false; }
    if (this.front) { this.front.canvas.width = 0; }
    this.front = j; this.job = null; return true;
  }
  clear() { for (const r of [this.front, this.job]) { if (r) { r.canvas.width = 0; } } this.front = null; this.job = null; }
}
/** Many links lie on each other: the more there are, the fainter one is. */
export const linkAlpha = (count: number) => Math.max(0.1, Math.min(0.34, 14 / Math.sqrt(count)));
