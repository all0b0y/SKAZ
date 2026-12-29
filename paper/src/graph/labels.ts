import { CROWD, toScreen } from './layout';
import type { Sim, SimNode, View } from './layout';
import type { Point } from './geometry';

/** Left and baseline of the text, in screen pixels. */
export interface PlacedLabel { node: SimNode; text: string; x: number; y: number }

export const LABEL_MAX = 24;
const HEIGHT = 17;
/** Above this many names the sheet is noise; at most this many pages are looked at to find them. */
const MOST = 90;
const LOOK = 1200;
const NEIGHBOURS = 24;

export const labelText = (title: string) => (title.length > LABEL_MAX ? `${title.slice(0, LABEL_MAX - 1)}…` : title);

export type Box = [left: number, top: number, right: number, bottom: number];
const FONT = '"SKAZ Inter", -apple-system, system-ui, sans-serif';

export function textPen(ctx: CanvasRenderingContext2D, widths: Map<string, number>) {
  function measure(text: string, weight: number, size: number) {
    const key = weight + '/' + size + '/' + text;
    const cached = widths.get(key);
    if (cached !== undefined) { return cached; }
    ctx.font = `${weight} ${size}px ${FONT}`;
    const width = ctx.measureText(text).width;
    widths.set(key, width);
    return width;
  }
  function write(text: string, x: number, y: number, color: string, weight: number, size: number, halo = true) {
    ctx.font = `${weight} ${size}px ${FONT}`;
    ctx.fillStyle = color;
    if (halo) { ctx.strokeText(text, x, y); }
    ctx.fillText(text, x, y);
  }
  ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic'; ctx.lineJoin = 'round';
  return { measure, write };
}

/** Boxes by 96 × 32 px squares of the screen: a new one is compared with its neighbours only. */
export class Taken {
  private squares = new Map<number, Array<Box>>();
  private each(b: Box, f: (key: number) => boolean): boolean {
    for (let y = Math.floor(b[1] / 32); y <= Math.floor(b[3] / 32); y += 1) {
      for (let x = Math.floor(b[0] / 96); x <= Math.floor(b[2] / 96); x += 1) { if (f(y * 4096 + x)) { return true; } }
    }
    return false;
  }
  has(b: Box) {
    return this.each(b, (key) => this.squares.get(key)?.some((o) => b[0] < o[2] && b[2] > o[0] && b[1] < o[3] && b[3] > o[1]) ?? false);
  }
  add(b: Box) {
    this.each(b, (key) => { const list = this.squares.get(key); if (list) { list.push(b); } else { this.squares.set(key, [b]); } return false; });
  }
}

export function labelSpot(taken: Taken, p: Point, r: number, w: number, width: number, height: number,
  away?: Point | null, dots?: Taken) {
  const below = { x: p.x - w / 2, y: p.y + r + 14 }, above = { x: p.x - w / 2, y: p.y - r - 6 };
  const right = { x: p.x + r + 6, y: p.y + 4 }, left = { x: p.x - r - 6 - w, y: p.y + 4 };
  const dx = away ? p.x - away.x : 0, dy = away ? p.y - away.y : 1;
  const spots = !away ? (dots ? [right, left, below, above] : [below, above, right, left])
    : Math.abs(dx) > Math.abs(dy) * 1.3 ? [dx > 0 ? right : left, dy > 0 ? below : above, below, above]
      : [dy > 0 ? below : above, dx > 0 ? right : left, left, right];
  for (const { x, y } of spots) {
    const box: Box = [x - 3, y - 12, x + w + 3, y - 12 + HEIGHT];
    if (x < 2 || x + w > width - 2 || box[1] < 0 || box[3] > height || taken.has(box) || dots?.has(box)) { continue; }
    taken.add(box);
    return { x, y, box };
  }
}

/**
 * Which names to show so that none sits on another: the selected page, the one under the pointer
 * and its neighbours, else the best linked pages in view. Around a focused page names point away from it.
 */
export function placeLabels(sim: Sim, view: View, focus: SimNode | null, measure: (text: string, strong: boolean) => number,
  scale: number, width: number, height: number): Array<PlacedLabel> {
  const taken = new Taken(); const out: Array<PlacedLabel> = []; const inView: Array<SimNode> = [];
  const near = focus ? sim.adj.get(focus.id) : undefined;
  const source = focus && near
    ? [focus, ...[...near].flatMap((id) => sim.byId.get(id) ?? []).sort((a, b) => b.links - a.links).slice(0, NEIGHBOURS)] : sim.order;
  for (let i = 0; i < source.length && inView.length < LOOK; i += 1) {
    const n = source[i]; if (!n) { continue; }
    const p = toScreen(view, n); const r = n.r * scale;
    if (p.x < -r || p.y < -r || p.x > width + r || p.y > height + r) { continue; }
    inView.push(n);
    // In a crowd a name may lie over small pages, never over the pages that matter most.
    if (inView.length <= (sim.nodes.length > CROWD ? 60 : CROWD)) { taken.add([p.x - r - 1, p.y - r - 1, p.x + r + 1, p.y + r + 1]); }
  }
  const most = Math.min(MOST, Math.max(16, width * height / 8000));
  const middle = focus ? toScreen(view, focus) : null;
  for (const n of inView) {
    if (out.length >= most) { break; }
    const text = labelText(n.node.title); const w = measure(text, n.node.kind === 'concept'); const p = toScreen(view, n); const r = n.r * scale;
    const spot = labelSpot(taken, p, r, w, width, height, n === focus ? null : middle);
    if (spot) { out.push({ node: n, text, x: spot.x, y: spot.y }); }
  }
  return out;
}
