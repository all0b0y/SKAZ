import type { Body, ForceGraph, Sim } from './layout';

/** Indices are immutable for the lifetime of one worker. No titles, sources or user documents cross. */
export interface LayoutSeed {
  type: 'start'; quiet: boolean; alpha: number;
  /** At least this many ms between two published frames. Above 300 pages only a rough picture is shown while it settles. */
  every: number;
  xy: Float32Array<ArrayBuffer>; degrees: Uint32Array<ArrayBuffer>; endpoints: Uint32Array<ArrayBuffer>;
}
export interface LayoutFrame { xy: Float32Array<ArrayBuffer>; settled: boolean; edit: number }
export type LayoutCommand = LayoutSeed | { type: 'motion'; quiet: boolean }
  | { type: 'drag'; index: number; x: number; y: number; fixed: boolean; edit: number }
  | { type: 'recycle'; xy: Float32Array<ArrayBuffer> };

export function encodeSeed(sim: Sim, quiet: boolean, every = 0): LayoutSeed {
  const xy = new Float32Array(sim.nodes.length * 2);
  const degrees = new Uint32Array(sim.nodes.length);
  const endpoints = new Uint32Array(sim.edges.length * 2);
  for (const n of sim.nodes) { xy[n.index * 2] = n.x; xy[n.index * 2 + 1] = n.y; degrees[n.index] = n.links; }
  sim.edges.forEach(({ a, b }, i) => { endpoints[i * 2] = a.index; endpoints[i * 2 + 1] = b.index; });
  return { type: 'start', quiet, every, alpha: sim.alpha0, xy, degrees, endpoints };
}

export function decodeSeed({ xy, degrees, endpoints, alpha }: LayoutSeed): ForceGraph {
  if (xy.length !== degrees.length * 2 || endpoints.length % 2) { throw new Error('Invalid graph layout dimensions'); }
  const nodes = Array.from(degrees, (links, i): Body => ({ x: xy[2 * i] ?? 0, y: xy[2 * i + 1] ?? 0, vx: 0, vy: 0, fixed: false, links }));
  const edges: ForceGraph['edges'] = [];
  for (let i = 0; i < endpoints.length; i += 2) {
    const a = nodes[endpoints[i] ?? -1]; const b = nodes[endpoints[i + 1] ?? -1];
    if (!a || !b) { throw new Error('Invalid graph layout endpoint'); }
    edges.push({ a, b });
  }
  return { nodes, edges, alpha };
}
