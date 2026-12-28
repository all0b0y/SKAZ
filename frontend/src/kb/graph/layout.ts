// Force layout of the wiki graph: a small, dependency-free simulation (decision v4/v5).
// Pure functions over plain objects so it is unit-testable and deterministic (seeded start).

import type { KbGraph, KbGraphEdge, KbGraphNode } from '../../api/kb/types.gen';
import { repelTree } from './repulsion';

export interface Body {
  x: number;
  y: number;
  vx: number;
  vy: number;
  links: number;
  fixed: boolean;
}

export interface ForceGraph {
  nodes: Array<Body>;
  edges: Array<{ a: Body; b: Body }>;
  alpha: number;
}

export interface SimNode extends Body {
  id: string;
  index: number;
  node: KbGraphNode;
  /** Radius in graph units, grows with the number of links. */
  r: number;
}

export interface Sim {
  nodes: Array<SimNode>;
  edges: Array<{ a: SimNode; b: SimNode; edge: KbGraphEdge }>;
  byId: Map<string, SimNode>;
  adj: Map<string, Set<string>>;
  alpha: number;
  geometryVersion: number;
  settled: boolean;
}

export interface View {
  x: number;
  y: number;
  k: number;
}

const REPULSE = 900;
const SPRING_LEN = 56;
const SPRING_K = 0.045;
const CENTER_K = 0.014;
const DAMP = 0.82;
/** A pair closer than this repels as if it were this far: two nodes on one spot don't fling apart. */
const NEAR_D2 = 16;
const TREE_THRESHOLD = 768;
/** The farthest a node moves in one step (graph units): no step can throw it off the canvas. */
const MAX_SPEED = 24;
/** Up to this many links a spring has its full strength; a hub's springs share it (bug 2). */
const FULL_SPRING_DEGREE = 6;
export const ALPHA_MIN = 0.002;
export const ZOOM_MIN = 0.3;
export const ZOOM_MAX = 4;

/** Seeded start positions: the same graph always opens the same way. */
export function createSim(graph: KbGraph, seed = 7, prior?: ReadonlyMap<string, { x: number; y: number }>): Sim {
  let s = seed;
  const rnd = () => { s = (s * 16_807) % 2_147_483_647; return s / 2_147_483_647; };
  const spread = 40 + Math.sqrt(graph.nodes.length) * 28;
  const nodes: Array<SimNode> = graph.nodes.map((node, index) => ({
    id: node.id, index, node, x: (rnd() - 0.5) * spread, y: (rnd() - 0.5) * spread * 0.75, vx: 0, vy: 0, r: 0, links: 0, fixed: false,
  }));
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const adj = new Map<string, Set<string>>(nodes.map((n) => [n.id, new Set<string>()]));
  const edges: Sim['edges'] = [];
  for (const edge of graph.edges) {
    const a = byId.get(edge.source);
    const b = byId.get(edge.target);
    if (!a || !b || a === b) {
      continue;
    }
    edges.push({ a, b, edge });
    adj.get(a.id)?.add(b.id);
    adj.get(b.id)?.add(a.id);
  }
  for (const n of nodes) {
    const neighbours = adj.get(n.id);
    n.links = neighbours?.size ?? 0;
    n.r = radius(n);
    if (!prior?.size) { continue; }
    const known = prior.get(n.id);
    if (known) { n.x = known.x; n.y = known.y; continue; }
    let x = 0; let y = 0; let count = 0;
    for (const id of neighbours ?? []) {
      const anchor = prior.get(id);
      if (anchor) { x += anchor.x; y += anchor.y; count += 1; }
    }
    if (count) {
      const angle = rnd() * Math.PI * 2;
      n.x = x / count + 12 * Math.cos(angle); n.y = y / count + 12 * Math.sin(angle);
    }
  }
  return { nodes, edges, byId, adj, alpha: 1, geometryVersion: 0, settled: false };
}

const radius = (n: SimNode) => 3 + Math.sqrt(Math.max(n.links, n.node.degree)) * 1.9 + (n.node.hub ? 1.5 : 0);

/** The API orders links by endpoint IDs. Retitling a node may reorder nodes, not the force topology. */
export function refreshMetadata(sim: Sim, graph: KbGraph): boolean {
  if (sim.nodes.length !== graph.nodes.length || sim.edges.length !== graph.edges.length ||
      !graph.nodes.every((n) => sim.byId.has(n.id)) || !graph.edges.every((e, i) => {
        const old = sim.edges[i]; return old?.a.id === e.source && old.b.id === e.target;
      })) { return false; }
  for (const node of graph.nodes) { const n = sim.byId.get(node.id); if (n) { n.node = node; n.r = radius(n); } }
  graph.edges.forEach((e, i) => {
    const link = sim.edges[i]; if (!link) { return; }
    if (link.edge.cross_folder !== e.cross_folder) { sim.geometryVersion += 1; }
    link.edge = e;
  });
  return true;
}

/**
 * One step of the simulation at strength `alpha`.
 *
 * Bug 2 (2026-10-26): with hundreds of links a hub summed hundreds of full-strength springs and the
 * explicit step overshot further each frame — coordinates reached ~1e30 and the canvas drew grey
 * wedges. Now a spring's strength is shared out by the smaller end's degree (as in d3-force), the
 * better-linked end moves less, near pairs can't produce unbounded repulsion, a step has a speed limit,
 * and a node that still ends up not finite goes back to the centre.
 */
export function tick(sim: ForceGraph, alpha = sim.alpha): void {
  const N = sim.nodes;
  if (N.length >= TREE_THRESHOLD) { repelTree(N, REPULSE * alpha, NEAR_D2); }
  else { repelPairs(N, alpha); }
  for (const { a, b } of sim.edges) {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const d = Math.sqrt(dx * dx + dy * dy) || 1;
    const da = a.links || 1;
    const db = b.links || 1;
    const share = Math.min(1, FULL_SPRING_DEGREE / Math.max(1, Math.min(da, db)));
    const f = (d - SPRING_LEN) * SPRING_K * alpha * share * 2;
    const toA = db / (da + db); // the end with fewer links does more of the moving
    a.vx += (dx / d) * f * toA; a.vy += (dy / d) * f * toA;
    b.vx -= (dx / d) * f * (1 - toA); b.vy -= (dy / d) * f * (1 - toA);
  }
  for (const n of N) {
    if (n.fixed) { n.vx = 0; n.vy = 0; continue; }
    n.vx -= n.x * CENTER_K * alpha;
    n.vy -= n.y * CENTER_K * alpha;
    n.vx *= DAMP; n.vy *= DAMP;
    const speed = Math.hypot(n.vx, n.vy);
    if (speed > MAX_SPEED) { n.vx *= MAX_SPEED / speed; n.vy *= MAX_SPEED / speed; }
    n.x += n.vx; n.y += n.vy;
    if (!Number.isFinite(n.x) || !Number.isFinite(n.y)) { n.x = 0; n.y = 0; n.vx = 0; n.vy = 0; }
  }
}

function repelPairs(nodes: ReadonlyArray<Body>, alpha: number): void {
  for (let i = 0; i < nodes.length; i += 1) {
    const p = nodes[i];
    if (!p) { continue; }
    for (let j = i + 1; j < nodes.length; j += 1) {
      const q = nodes[j];
      if (!q) { continue; }
      let dx = q.x - p.x;
      let dy = q.y - p.y;
      const d2 = Math.max(dx * dx + dy * dy, NEAR_D2);
      const d = Math.sqrt(dx * dx + dy * dy) || 1;
      const f = (REPULSE / d2) * alpha;
      dx /= d; dy /= d;
      p.vx -= dx * f; p.vy -= dy * f;
      q.vx += dx * f; q.vy += dy * f;
    }
  }
}

/** Advance the cooling simulation by one frame; false when it has come to rest. */
export function step(sim: ForceGraph): boolean {
  if (sim.alpha < ALPHA_MIN) {
    return false;
  }
  tick(sim, sim.alpha);
  sim.alpha *= 0.985;
  return sim.alpha >= ALPHA_MIN;
}

/** Run the whole cooling at once (reduced motion: the final layout, no animation). */
export function settle(sim: Sim, maxSteps = 500): void {
  for (let i = 0; i < maxSteps && step(sim); i += 1) { /* cooling */ }
  sim.alpha = 0;
}

export function reheat(sim: ForceGraph, to = 0.3): void {
  sim.alpha = Math.max(sim.alpha, to);
}

export function bounds(sim: Sim) {
  if (sim.nodes.length === 0) {
    return { minX: -1, maxX: 1, minY: -1, maxY: 1 };
  }
  let minX = Infinity; let maxX = -Infinity; let minY = Infinity; let maxY = -Infinity;
  for (const n of sim.nodes) {
    minX = Math.min(minX, n.x - n.r); maxX = Math.max(maxX, n.x + n.r);
    minY = Math.min(minY, n.y - n.r); maxY = Math.max(maxY, n.y + n.r);
  }
  return { minX, maxX, minY, maxY };
}

/**
 * View that shows the whole graph with a margin; `bottom` keeps a strip free under it (the
 * canvas hint line), so the hint is never drawn over nodes and labels.
 */
export function fit(sim: Sim, width: number, height: number, margin = 36, bottom = 0): View {
  const b = bounds(sim);
  const w = Math.max(1, b.maxX - b.minX);
  const h = Math.max(1, b.maxY - b.minY);
  const free = Math.max(1, height - bottom);
  const k = clampZoom(Math.min((width - margin * 2) / w, (free - margin * 2) / h, 2.2));
  return { k, x: width / 2 - ((b.minX + b.maxX) / 2) * k, y: free / 2 - ((b.minY + b.maxY) / 2) * k };
}

export function clampZoom(k: number): number {
  return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, k));
}

/** Zoom by `factor` keeping the graph point under (mx, my) in place. */
export function zoomAt(view: View, mx: number, my: number, factor: number): View {
  const k = clampZoom(view.k * factor);
  return { k, x: mx - ((mx - view.x) * k) / view.k, y: my - ((my - view.y) * k) / view.k };
}

export function toScreen(view: View, n: { x: number; y: number }) {
  return { x: view.x + n.x * view.k, y: view.y + n.y * view.k };
}

export function toGraph(view: View, mx: number, my: number) {
  return { x: (mx - view.x) / view.k, y: (my - view.y) / view.k };
}

/** The node under the pointer, with a forgiving hit radius. */
export function pick(sim: Sim, view: View, mx: number, my: number): SimNode | null {
  let best: SimNode | null = null;
  let bestD = Infinity;
  for (const n of sim.nodes) {
    const p = toScreen(view, n);
    const d = (p.x - mx) ** 2 + (p.y - my) ** 2;
    if (d < bestD) { bestD = d; best = n; }
  }
  if (!best) {
    return null;
  }
  const hit = Math.max(10, best.r * view.k + 4);
  return bestD <= hit * hit ? best : null;
}

export interface PlacedLabel {
  id: string;
  text: string;
  /** Top-centre of the text, in screen pixels. */
  x: number;
  y: number;
}

export const LABEL_MAX = 28;
const LABEL_H = 15;
const LABEL_PAD = 3;

export function labelText(title: string): string {
  return title.length > LABEL_MAX ? `${title.slice(0, LABEL_MAX - 1)}…` : title;
}

/**
 * Which labels to draw so none sits on another (QA C5): candidates by importance — the selected
 * node, the hovered one, its neighbours, then by number of links — and each is placed only if
 * its box doesn't overlap a placed one. Zooming in makes room, so more labels appear; the
 * selected and hovered labels always show.
 */
export function placeLabels(sim: Sim, view: View, focus: string | null, selected: string | null,
  measure: (text: string) => number, scale = 1, viewport?: { width: number; height: number }): Array<PlacedLabel> {
  const near = focus ? sim.adj.get(focus) : undefined;
  const rank = (n: SimNode) => (n.id === selected ? 0 : n.id === focus ? 1 : near?.has(n.id) ? 2 : 3);
  const candidates = sim.nodes
    .filter((n) => {
      if (!showsLabel(n, sim, view, focus, selected)) { return false; }
      if (!viewport) { return true; }
      const p = toScreen(view, n); const y = p.y + n.r * scale + 4;
      // Conservative half-width for a capped 28-character, 12px label, including wide glyphs.
      return y >= -LABEL_H && y <= viewport.height && p.x >= -LABEL_MAX * 12 && p.x <= viewport.width + LABEL_MAX * 12;
    })
    .sort((a, b) => rank(a) - rank(b) || b.links - a.links || a.node.title.localeCompare(b.node.title));
  const boxes: Array<{ l: number; r: number; t: number; b: number }> = [];
  const placed: Array<PlacedLabel> = [];
  for (const n of candidates) {
    const text = labelText(n.node.title);
    const p = toScreen(view, n);
    const y = p.y + n.r * scale + 4;
    const must = rank(n) < 2;
    // If the centre already lies inside text on this row, no measured width can make it fit.
    if (!must && boxes.some((o) => o.l < p.x && p.x < o.r && y - 1 < o.b && o.t < y + LABEL_H)) { continue; }
    const half = measure(text) / 2 + LABEL_PAD;
    const box = { l: p.x - half, r: p.x + half, t: y - 1, b: y + LABEL_H };
    if (viewport && (box.r < 0 || box.l > viewport.width)) { continue; }
    if (!must && boxes.some((o) => box.l < o.r && o.l < box.r && box.t < o.b && o.t < box.b)) {
      continue;
    }
    boxes.push(box);
    placed.push({ id: n.id, text, x: p.x, y });
  }
  return placed;
}

/** Labels only where they help: hubs, the selected node, the hovered one and its neighbours. */
export function showsLabel(n: SimNode, sim: Sim, view: View, focus: string | null, selected: string | null): boolean {
  if (n.id === focus || n.id === selected || n.node.hub) {
    return true;
  }
  if (focus && sim.adj.get(focus)?.has(n.id)) {
    return true;
  }
  // Zoomed in, every node may have a label; placeLabels keeps only those that fit.
  return view.k > 1.4;
}
