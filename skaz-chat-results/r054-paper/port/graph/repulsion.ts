import type { Body } from './layout';

// Barnes–Hut with the same rules as before (leaf 8, depth 16, a group counts as one body when
// size² < 0.64·d²). The tree used to be objects and arrays built anew on each of the 412 steps;
// it is now flat arrays that are reused, and a cell is a range of `order`.
const LEAF_SIZE = 8;
const MAX_DEPTH = 16;

let capacity = 0;
let X = new Float64Array(0); let Y = new Float64Array(0);
let order = new Int32Array(0); let spare = new Int32Array(0); let place = new Int32Array(0);
let cells = 0;
let cellX = new Float64Array(0); let cellY = new Float64Array(0); let cellSize = new Float64Array(0);
let sumX = new Float64Array(0); let sumY = new Float64Array(0);
let from = new Int32Array(0); let to = new Int32Array(0); let next = new Int32Array(0); let leaf = new Uint8Array(0);

function reserve(count: number) {
  if (count <= capacity) { return; }
  capacity = Math.ceil(count * 1.25);
  X = new Float64Array(capacity); Y = new Float64Array(capacity);
  order = new Int32Array(capacity); spare = new Int32Array(capacity); place = new Int32Array(capacity);
  growCells(capacity * 2);
}

function growCells(size: number) {
  const f = (old: Float64Array) => { const a = new Float64Array(size); a.set(old); return a; };
  const i = (old: Int32Array) => { const a = new Int32Array(size); a.set(old); return a; };
  cellX = f(cellX); cellY = f(cellY); cellSize = f(cellSize); sumX = f(sumX); sumY = f(sumY);
  from = i(from); to = i(to); next = i(next);
  const l = new Uint8Array(size); l.set(leaf); leaf = l;
}

/** Cells are written in depth-first order, so a cell's children start right after it and `next` skips the branch. */
function build(start: number, end: number, x: number, y: number, size: number, depth: number): void {
  if (cells === cellX.length) { growCells(cells * 2); }
  const at = cells; cells += 1;
  let sx = 0; let sy = 0;
  for (let i = start; i < end; i += 1) { const p = order[i] ?? 0; sx += X[p] ?? 0; sy += Y[p] ?? 0; }
  cellX[at] = x; cellY[at] = y; cellSize[at] = size; sumX[at] = sx; sumY[at] = sy; from[at] = start; to[at] = end;
  const few = end - start <= LEAF_SIZE;
  // Coincident nodes must not subdivide forever or fall back to all pairs: such a cell stays one body.
  leaf[at] = few ? 1 : depth === MAX_DEPTH || size < 0.01 ? 2 : 0;
  if (leaf[at] === 0) {
    let a = 0; let b = 0; let c = 0;
    for (let i = start; i < end; i += 1) {
      const p = order[i] ?? 0; const q = ((X[p] ?? 0) >= x ? 1 : 0) + ((Y[p] ?? 0) >= y ? 2 : 0);
      if (q === 0) { a += 1; } else if (q === 1) { b += 1; } else if (q === 2) { c += 1; }
    }
    const s1 = start + a; const s2 = s1 + b; const s3 = s2 + c;
    let i0 = start; let i1 = s1; let i2 = s2; let i3 = s3;
    for (let i = start; i < end; i += 1) {
      const p = order[i] ?? 0; const q = ((X[p] ?? 0) >= x ? 1 : 0) + ((Y[p] ?? 0) >= y ? 2 : 0);
      if (q === 0) { spare[i0] = p; i0 += 1; } else if (q === 1) { spare[i1] = p; i1 += 1; }
      else if (q === 2) { spare[i2] = p; i2 += 1; } else { spare[i3] = p; i3 += 1; }
    }
    for (let i = start; i < end; i += 1) { order[i] = spare[i] ?? 0; }
    const m = size / 4; const half = size / 2;
    if (a) { build(start, s1, x - m, y - m, half, depth + 1); }
    if (b) { build(s1, s2, x + m, y - m, half, depth + 1); }
    if (c) { build(s2, s3, x - m, y + m, half, depth + 1); }
    if (s3 < end) { build(s3, end, x + m, y + m, half, depth + 1); }
  }
  next[at] = cells;
}

export function repelTree(nodes: ReadonlyArray<Body>, strength: number, near: number): void {
  const count = nodes.length;
  reserve(count);
  let left = Infinity; let right = -Infinity; let top = Infinity; let bottom = -Infinity;
  for (let i = 0; i < count; i += 1) {
    const n = nodes[i]; if (!n) { continue; }
    X[i] = n.x; Y[i] = n.y; order[i] = i;
    left = Math.min(left, n.x); right = Math.max(right, n.x); top = Math.min(top, n.y); bottom = Math.max(bottom, n.y);
  }
  cells = 0;
  build(0, count, (left + right) / 2, (top + bottom) / 2, Math.max(right - left, bottom - top), 0);
  for (let i = 0; i < count; i += 1) { place[order[i] ?? 0] = i; }
  for (let i = 0; i < count; i += 1) {
    const n = nodes[i]; if (!n || n.fixed) { continue; }
    const x = X[i] ?? 0; const y = Y[i] ?? 0; const mine = place[i] ?? 0;
    let vx = 0; let vy = 0; let c = 0;
    while (c < cells) {
      const a = from[c] ?? 0; const b = to[c] ?? 0; const kind = leaf[c] ?? 0;
      const inside = mine >= a && mine < b;
      if (kind === 1) {
        for (let j = a; j < b; j += 1) {
          const q = order[j] ?? 0; if (q === i) { continue; }
          const dx = (X[q] ?? 0) - x; const dy = (Y[q] ?? 0) - y; const d2 = dx * dx + dy * dy;
          if (d2) { const f = strength / (Math.sqrt(d2) * Math.max(d2, near)); vx -= dx * f; vy -= dy * f; }
        }
        c = next[c] ?? cells; continue;
      }
      const others = b - a - Number(inside);
      const dx = ((sumX[c] ?? 0) - (inside ? x : 0)) / others - x;
      const dy = ((sumY[c] ?? 0) - (inside ? y : 0)) / others - y;
      const d2 = dx * dx + dy * dy; const size = cellSize[c] ?? 0;
      if (kind === 2 || (!inside && size * size < 0.64 * d2)) {
        if (d2) { const f = strength * others / (Math.sqrt(d2) * Math.max(d2, near)); vx -= dx * f; vy -= dy * f; }
        c = next[c] ?? cells; continue;
      }
      c += 1;
    }
    n.vx += vx; n.vy += vy;
  }
}
