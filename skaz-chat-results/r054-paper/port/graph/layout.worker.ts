import { decodeSeed } from './layoutChannel';
import type { LayoutCommand, LayoutFrame } from './layoutChannel';
import { ALPHA_MIN, reheat, step } from './layout';
import type { ForceGraph } from './layout';

let sim: ForceGraph | null = null;
let buffer: LayoutFrame['xy'] | null = null;
let quiet = false;
let dirty = false;
let edit = 0;
let every = 0;
let published = 0;
let timer: ReturnType<typeof setTimeout> | undefined;

/** A single transferable buffer is the credit: an occluded or slow renderer never queues snapshots. */
function publish() {
  if (!sim || !buffer || !dirty) { return; }
  const settled = sim.alpha < ALPHA_MIN;
  if (!settled && (quiet || performance.now() - published < every)) { return; }
  published = performance.now();
  const xy = buffer;
  sim.nodes.forEach((n, i) => { xy[2 * i] = n.x; xy[2 * i + 1] = n.y; });
  buffer = null; dirty = false;
  const frame: LayoutFrame = { xy, edit, settled };
  self.postMessage(frame, { transfer: [xy.buffer] });
}

function schedule() {
  if (!sim || sim.alpha < ALPHA_MIN || timer !== undefined) { return; }
  timer = setTimeout(() => {
    timer = undefined;
    if (!sim) { return; }
    const until = performance.now() + 12;
    for (let i = 0; i < (quiet || every ? 24 : 3); i += 1) {
      if (!step(sim) || performance.now() >= until) { break; }
    }
    dirty = true; publish(); schedule();
  }, quiet || every ? 0 : 12);
}

self.onmessage = ({ data }: MessageEvent<LayoutCommand>) => {
  switch (data.type) {
    case 'start':
      sim = decodeSeed(data); buffer = data.xy; quiet = data.quiet; every = data.every; schedule(); break;
    case 'motion':
      quiet = data.quiet; publish(); break;
    case 'recycle':
      buffer = data.xy; publish(); break;
    case 'drag': {
      const n = sim?.nodes[data.index];
      if (!sim || !n) { break; }
      edit = data.edit; n.x = data.x; n.y = data.y; n.fixed = data.fixed; n.vx = 0; n.vy = 0;
      if (!quiet) { reheat(sim); }
      dirty = true; publish(); schedule(); break;
    }
  }
};
