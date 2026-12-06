import type { SimNode } from './layout';

const LEAF_SIZE = 8;
const MAX_DEPTH = 16;

interface Cell {
  x: number;
  y: number;
  size: number;
  count: number;
  sumX: number;
  sumY: number;
  points: ReadonlyArray<SimNode> | null;
  children: Array<Cell | null>;
}

const quadrant = (p: SimNode, x: number, y: number) => (p.x >= x ? 1 : 0) + (p.y >= y ? 2 : 0);

function cell(points: ReadonlyArray<SimNode>, x: number, y: number, size: number, depth: number): Cell {
  let sumX = 0; let sumY = 0;
  for (const p of points) { sumX += p.x; sumY += p.y; }
  const base = { x, y, size, count: points.length, sumX, sumY };
  if (points.length <= LEAF_SIZE) { return { ...base, points, children: [] }; }
  // Coincident nodes must not subdivide forever or fall back to all pairs.
  if (depth === MAX_DEPTH || size < 0.01) { return { ...base, points: null, children: [] }; }
  const groups = [new Array<SimNode>(), new Array<SimNode>(), new Array<SimNode>(), new Array<SimNode>()];
  for (const p of points) { groups[quadrant(p, x, y)]?.push(p); }
  const quarter = size / 4;
  const children = groups.map((group, i) => group.length > 0
    ? cell(group, x + (i & 1 ? quarter : -quarter), y + (i & 2 ? quarter : -quarter), size / 2, depth + 1)
    : null);
  return { ...base, points: null, children };
}

function push(p: SimNode, dx: number, dy: number, d2: number, strength: number, near: number): void {
  if (!d2) { return; }
  const force = strength / (Math.sqrt(d2) * Math.max(d2, near));
  p.vx -= dx * force;
  p.vy -= dy * force;
}

function visit(p: SimNode, node: Cell, contains: boolean, strength: number, near: number): void {
  const count = node.count - Number(contains);
  if (!count) { return; }
  if (node.points) {
    for (const q of node.points) {
      if (q === p) { continue; }
      const dx = q.x - p.x; const dy = q.y - p.y;
      push(p, dx, dy, dx * dx + dy * dy, strength, near);
    }
    return;
  }
  const dx = (node.sumX - (contains ? p.x : 0)) / count - p.x;
  const dy = (node.sumY - (contains ? p.y : 0)) / count - p.y;
  const d2 = dx * dx + dy * dy;
  if (node.children.length === 0 || (!contains && node.size * node.size < 0.64 * d2)) {
    push(p, dx, dy, d2, strength * count, near);
    return;
  }
  const own = contains ? quadrant(p, node.x, node.y) : -1;
  for (let i = 0; i < node.children.length; i += 1) {
    const child = node.children[i];
    if (child) { visit(p, child, i === own, strength, near); }
  }
}

/** Barnes–Hut: distant groups contribute as one body. Nearby forces use the original formula. */
export function repelTree(nodes: ReadonlyArray<SimNode>, strength: number, near: number): void {
  let left = Infinity; let right = -Infinity; let top = Infinity; let bottom = -Infinity;
  for (const n of nodes) {
    left = Math.min(left, n.x); right = Math.max(right, n.x);
    top = Math.min(top, n.y); bottom = Math.max(bottom, n.y);
  }
  const root = cell(nodes, (left + right) / 2, (top + bottom) / 2, Math.max(right - left, bottom - top), 0);
  for (const n of nodes) { if (!n.fixed) { visit(n, root, true, strength, near); } }
}
