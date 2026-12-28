import { describe, expect, it, vi } from 'vitest';
import type { KbGraph } from '../types';
import { bounds, createSim, fit, settle, step, toScreen, zoomAt, ZOOM_MAX, ZOOM_MIN } from './layout';

function graph(n: number, edges: Array<[number, number]>, hub: Array<number> = []): KbGraph {
  return {
    nodes: Array.from({ length: n }, (_, i) => ({ id: `n${i}`, kind: 'concept' as const, title: `Node ${i}`, folder_ids: [i % 2 ? 'a' : 'b'], degree: 0, hub: hub.includes(i) })),
    edges: edges.map(([a, b]) => ({ source: `n${a}`, target: `n${b}`, kind: 'link' as const, cross_folder: a % 2 !== b % 2, page_id: null, block_id: null })),
  };
}

const dist = (a: { x: number; y: number }, b: { x: number; y: number }) => Math.hypot(a.x - b.x, a.y - b.y);


describe('Graph force layout (own, no library)', () => {
  it('bounds repulsion work on a large graph without dropping nodes or moving a pinned node', () => {
    const count = 1000;
    const sim = createSim(graph(count, []));
    const pinned = sim.byId.get('n10')!;
    pinned.fixed = true;
    const position = [pinned.x, pinned.y];
    const squareRoot = vi.spyOn(Math, 'sqrt');
    let distanceCalculations: number;
    try {
      expect(step(sim)).toBe(true);
      distanceCalculations = squareRoot.mock.calls.length;
    } finally {
      squareRoot.mockRestore();
    }
    expect(distanceCalculations).toBeLessThan(120 * count);
    expect(sim.nodes).toHaveLength(count);
    expect(sim.nodes.every((n) => Number.isFinite(n.x) && Number.isFinite(n.y))).toBe(true);
    expect([pinned.x, pinned.y]).toEqual(position);
  });

  it('a big dense library with hubs stays a graph: finite, bounded, fits above the minimum zoom (bug 2)', () => {
    // Like the user's wiki (450 concepts + 55 pages); hubs collect hundreds of links.
    let s = 3;
    const rnd = () => { s = (s * 16_807) % 2_147_483_647; return s / 2_147_483_647; };
    for (const count of [1500, 6000]) {
      const edges: Array<[number, number]> = [];
      for (let i = 0; i < count; i += 1) {
        const a = Math.floor(rnd() ** 2 * 505);
        const b = Math.floor(rnd() * 505);
        if (a !== b) {
          edges.push([a, b]);
        }
      }
      const sim = createSim(graph(505, edges, [0, 1, 2, 3, 4]));
      for (let i = 0; i < 80; i += 1) {
        step(sim);
      }
      while (step(sim)) { /* the frames the panel animates */ }
      expect(sim.nodes.every((n) => Number.isFinite(n.x) && Number.isFinite(n.y))).toBe(true);
      const b = bounds(sim);
      expect(Math.max(b.maxX - b.minX, b.maxY - b.minY)).toBeLessThan(3000);
      expect(fit(sim, 900, 700).k).toBeGreaterThan(ZOOM_MIN);
    }
  });

  it('starts the same way for the same graph and ignores edges to unknown nodes', () => {
    const g = graph(6, [[0, 1], [1, 2], [0, 9]]);
    const a = createSim(g);
    const b = createSim(g);
    expect(a.nodes.map((n) => [n.x, n.y])).toEqual(b.nodes.map((n) => [n.x, n.y]));
    expect(a.edges).toHaveLength(2);
    expect(a.adj.get('n0')).toEqual(new Set(['n1']));
  });

  it('retains surviving coordinates by ID and places an addition near its known neighbours', () => {
    const old = createSim(graph(2, [[0, 1]]));
    const a = old.byId.get('n0')!;
    a.x = 820; a.y = -450;
    const fresh = graph(3, [[0, 1], [0, 2]]);
    fresh.nodes.reverse();
    const next = createSim(fresh, 7, old.byId);
    expect([next.byId.get('n0')!.x, next.byId.get('n0')!.y]).toEqual([820, -450]);
    expect(dist(next.byId.get('n2')!, a)).toBeLessThan(25);
    expect(dist(next.byId.get('n2')!, a)).toBeGreaterThan(0);
  });

  it('cools down to rest: linked nodes end up closer than unlinked ones, nothing overlaps', () => {
    const sim = createSim(graph(8, [[0, 1], [2, 3], [4, 5], [6, 7], [0, 2]]));
    settle(sim);
    expect(sim.alpha).toBe(0);
    expect(step(sim)).toBe(false);
    const [n0, n1, n7] = [sim.byId.get('n0')!, sim.byId.get('n1')!, sim.byId.get('n7')!];
    expect(dist(n0, n1)).toBeLessThan(dist(n0, n7));
    for (const p of sim.nodes) {
      for (const q of sim.nodes) { if (p !== q) { expect(dist(p, q)).toBeGreaterThan(4);
    } } }
  });

  it('fits the whole graph into the canvas and zooms around the pointer', () => {
    const sim = createSim(graph(12, [[0, 1], [1, 2], [2, 3]]));
    settle(sim);
    const view = fit(sim, 400, 300);
    const b = bounds(sim);
    for (const corner of [{ x: b.minX, y: b.minY }, { x: b.maxX, y: b.maxY }]) {
      const p = toScreen(view, corner);
      expect(p.x).toBeGreaterThanOrEqual(0); expect(p.x).toBeLessThanOrEqual(400);
      expect(p.y).toBeGreaterThanOrEqual(0); expect(p.y).toBeLessThanOrEqual(300);
    }
    const before = { x: (120 - view.x) / view.k, y: (80 - view.y) / view.k };
    const zoomed = zoomAt(view, 120, 80, 2);
    expect(toScreen(zoomed, before).x).toBeCloseTo(120);
    expect(toScreen(zoomed, before).y).toBeCloseTo(80);
    expect(zoomAt(view, 0, 0, 1000).k).toBe(ZOOM_MAX);
  });

  it('fit leaves the hint strip under the graph free', () => {
    const sim = createSim(graph(12, [[0, 1], [1, 2], [2, 3]]));
    settle(sim);
    const view = fit(sim, 400, 300, 36, 26);
    expect(toScreen(view, { x: 0, y: bounds(sim).maxY }).y).toBeLessThanOrEqual(300 - 26);
  });

});
