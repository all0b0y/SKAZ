import { afterEach, describe, expect, it, vi } from 'vitest';
import type { KbGraph } from '../types';
import { graphView } from './graphView';

const ink = () => ({ text: '#222', muted: '#666', soft: '#aaa', paper: '#fff', accent: '#24b' });

function setup(count: number) {
  const graph: KbGraph = {
    nodes: Array.from({ length: count }, (_, i) => ({
      id: String(i), kind: 'concept', title: 'Page ' + i, folder_ids: [], degree: 0, hub: false,
    })),
    edges: [],
  };
  // Leave the camera at its initial 1:1 view so pointer coordinates are graph coordinates.
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  const frames = new Map<number, FrameRequestCallback>();
  let id = 0;
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { frames.set(++id, callback); return id; });
  vi.stubGlobal('cancelAnimationFrame', (key: number) => frames.delete(key));
  const flush = () => {
    const list = Array.from(frames.values());
    frames.clear();
    for (const callback of list) { callback(0); }
  };
  const canvas = document.createElement('canvas');
  canvas.setPointerCapture = vi.fn();
  vi.spyOn(canvas, 'getContext').mockReturnValue(null);
  const pointer = (name: string, x: number, y: number) => {
    canvas.dispatchEvent(new MouseEvent('pointer' + name, {clientX: x, clientY: y}));
  };
  const stub: Worker = Object.assign(new EventTarget(), {
    postMessage: vi.fn(), terminate: vi.fn(), onmessage: null, onmessageerror: null, onerror: null,
  });
  const worker = vi.fn(() => stub);
  const onRest = vi.fn();
  return { graph, canvas, pointer, frames, flush, stub, worker, onRest };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Paper graph', () => {
  it('saves the final worker snapshot once and releases a pending frame and worker on exit', () => {
    const { graph, canvas, frames, flush, stub, worker, onRest } = setup(2);
    const view = graphView(canvas, graph, { ink, worker, onRest });
    expect(stub.postMessage).toHaveBeenCalledWith(expect.objectContaining({type: 'start', every: 0}), expect.any(Array));
    const xy = new Float32Array([30, 40, 80, 90]);
    const send = (settled: boolean) => { stub.onmessage?.(new MessageEvent('message', {data: {xy, settled, edit: 0}})); };
    send(false); flush();
    expect(onRest).not.toHaveBeenCalled();
    send(true); flush();
    expect(onRest).toHaveBeenCalledWith(new Map([['0', {x: 30, y: 40}], ['1', {x: 80, y: 90}]]));
    view.repaint();
    expect(frames.size).toBe(1);
    view.dispose();
    expect(frames.size).toBe(0);
    expect(view.bytes).toBe(0);
    expect(stub.terminate).toHaveBeenCalledOnce();
    expect(stub.onmessage).toBeNull();
    expect(onRest).toHaveBeenCalledOnce();
  });

  it('keeps a restored small graph draggable and persists the moved node without a new layout', () => {
    const { graph, canvas, pointer, flush, worker, onRest } = setup(2);
    const places = new Map([['0', {x: 30, y: 40}], ['1', {x: 80, y: 90}]]);
    const view = graphView(canvas, graph, { ink, worker, onRest, places });
    pointer('down', 30, 40);
    pointer('move', 50, 60); flush();
    expect(onRest).not.toHaveBeenCalled();
    pointer('up', 50, 60); flush();
    expect(view.sim.byId.get('0')).toMatchObject({x: 50, y: 60, fixed: false});
    expect(onRest).toHaveBeenCalledWith(new Map([['0', {x: 50, y: 60}], ['1', {x: 80, y: 90}]]));
    expect(worker).not.toHaveBeenCalled();
    view.dispose();
  });

  it('requests only two snapshots per second for more than 300 pages', () => {
    const { graph, canvas, stub, worker } = setup(301);
    const view = graphView(canvas, graph, { ink, worker });
    expect(stub.postMessage).toHaveBeenCalledWith(expect.objectContaining({type: 'start', every: 500}), expect.any(Array));
    view.dispose();
  });
});
