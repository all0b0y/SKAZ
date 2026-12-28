import type { Sim, View } from './layout';

/** Reject only when both endpoints are outside on the same side. A crossing line stays visible. */
function strokeLinks(ctx: CanvasRenderingContext2D, sim: Sim, view: View, w: number, h: number, focus: string | null) {
  const paths: [Path2D, Path2D] = [new Path2D(), new Path2D()];
  const counts: [number, number] = [0, 0];
  for (const { a, b, edge } of sim.edges) {
    if (focus !== null && a.id !== focus && b.id !== focus) { continue; }
    const x = a.x * view.k + view.x; const y = a.y * view.k + view.y;
    const u = b.x * view.k + view.x; const v = b.y * view.k + view.y;
    if ((x < -2 && u < -2) || (y < -2 && v < -2) || (x > w + 2 && u > w + 2) || (y > h + 2 && v > h + 2)) { continue; }
    const i = edge.cross_folder ? 1 : 0;
    const p = paths[i]; p.moveTo(x, y); p.lineTo(u, v); counts[i] += 1;
    // Bound each raster path as well as batching Canvas calls; a single enormous dashed path is costly.
    if (counts[i] === 96) { ctx.setLineDash(i ? [4, 3] : []); ctx.stroke(p); paths[i] = new Path2D(); counts[i] = 0; }
  }
  for (const i of [0, 1] as const) { if (counts[i]) { ctx.setLineDash(i ? [4, 3] : []); ctx.stroke(paths[i]); } }
  ctx.setLineDash([]);
}

interface Layer { canvas: HTMLCanvasElement; x: number; y: number; k: number; width: number; height: number; dpr: number; version: number; color: string }
const layers = new WeakMap<Sim, Layer>();
const PAD = 96;

/** One bounded viewport-sized raster for dense, stationary edges. Hover adds only the incident paths. */
export function drawEdges(ctx: CanvasRenderingContext2D, sim: Sim, view: View, w: number, h: number, focus: string | null, line: string, accent: string) {
  ctx.lineWidth = 1; ctx.strokeStyle = line;
  if (sim.settled && sim.edges.length >= 1500) {
    const dpr = Math.min(2, ctx.canvas.width / w); // fine nodes and type are always drawn at native resolution
    let layer = layers.get(sim);
    if (!layer || layer.version !== sim.geometryVersion || layer.k !== view.k || layer.width !== w || layer.height !== h ||
        layer.color !== line || layer.dpr !== dpr || Math.abs(view.x - layer.x) > PAD || Math.abs(view.y - layer.y) > PAD) {
      const canvas = layer?.canvas ?? document.createElement('canvas');
      const width = w + PAD * 2; const height = h + PAD * 2;
      canvas.width = Math.ceil(width * dpr); canvas.height = Math.ceil(height * dpr);
      const surface = canvas.getContext('2d');
      if (surface) {
        surface.setTransform(dpr, 0, 0, dpr, 0, 0); surface.strokeStyle = line;
        strokeLinks(surface, sim, { x: view.x + PAD, y: view.y + PAD, k: view.k }, width, height, null);
        layer = { canvas, x: view.x, y: view.y, k: view.k, width: w, height: h, dpr, version: sim.geometryVersion, color: line };
        layers.set(sim, layer);
      } else { layer = undefined; }
    }
    ctx.globalAlpha = focus ? 0.08 : 0.55;
    if (layer) { ctx.drawImage(layer.canvas, view.x - layer.x - PAD, view.y - layer.y - PAD, layer.canvas.width / dpr, layer.canvas.height / dpr); }
    else { strokeLinks(ctx, sim, view, w, h, null); }
  } else {
    ctx.globalAlpha = focus ? 0.08 : 0.55; strokeLinks(ctx, sim, view, w, h, null);
  }
  if (focus) {
    ctx.globalAlpha = 0.9; ctx.strokeStyle = accent; ctx.lineWidth = 1.4; strokeLinks(ctx, sim, view, w, h, focus);
  }
}
