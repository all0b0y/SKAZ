import { encodeSeed } from './layoutChannel';
import type { LayoutCommand, LayoutFrame } from './layoutChannel';
import type { Sim, SimNode } from './layout';

export interface LayoutSession {
  consume: () => boolean;
  motion: (quiet: boolean) => void;
  drag: (node: SimNode, fixed: boolean) => void;
  dispose: () => void;
}

const layoutWorker = () => new Worker(new URL('./layout.worker.ts', import.meta.url), { type: 'module', name: 'SKAZ graph layout' });

/** Owns exactly one graph generation. Only a RAF consumes coordinates; DOM state never restarts it. */
export function startLayout(sim: Sim, initiallyQuiet: boolean, repaint: () => void, failed: () => void, every = 0, makeWorker = layoutWorker): LayoutSession {
  const worker = makeWorker();
  let pending: LayoutFrame | null = null;
  let quiet = initiallyQuiet; let edit = 0; let closed = false;
  const send = (message: LayoutCommand) => { if (!closed) { worker.postMessage(message); } };
  const recycle = (frame: LayoutFrame) => worker.postMessage({ type: 'recycle', xy: frame.xy } satisfies LayoutCommand, [frame.xy.buffer]);
  const dispose = () => {
    if (closed) { return; }
    closed = true; pending = null;
    worker.onmessage = null; worker.onerror = null; worker.onmessageerror = null; worker.terminate();
  };
  worker.onmessage = ({ data }: MessageEvent<LayoutFrame>) => {
    if (closed) { return; }
    if (data.edit !== edit || (quiet && !data.settled)) { recycle(data); return; }
    pending = data; repaint();
  };
  worker.onerror = worker.onmessageerror = () => { dispose(); failed(); };
  const seed = encodeSeed(sim, quiet, every);
  try { worker.postMessage(seed, [seed.xy.buffer, seed.degrees.buffer, seed.endpoints.buffer]); }
  catch (error) { dispose(); throw error; }
  return {
    consume() {
      const frame = pending;
      if (!frame || closed) { return false; }
      pending = null;
      const use = frame.edit === edit && (!quiet || frame.settled);
      if (use) {
        sim.geometryVersion += 1; sim.settled = frame.settled;
        for (const n of sim.nodes) {
          if (!n.fixed) { n.x = frame.xy[n.index * 2] ?? n.x; n.y = frame.xy[n.index * 2 + 1] ?? n.y; }
        }
      }
      recycle(frame); return use;
    },
    motion(value) { if (value !== quiet) { quiet = value; send({ type: 'motion', quiet }); } },
    drag(n, fixed) { edit += 1; send({ type: 'drag', index: n.index, x: n.x, y: n.y, fixed, edit }); },
    dispose,
  };
}
