import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FAR, islandView } from './islandView';
import type { IslandOptions } from './islandView';
import { arrange } from './islands';
import type { Point } from './islands';
import { DEFAULT_LINES, sceneOf, visible } from './scene';
import type { Scene } from './scene';
import { paper } from './testCanvas';
import type { Paper, Spot, Text } from './testCanvas';
import { graphOf, inside, library, must, problems } from './testScenes';
import type { Draft, Link } from './testScenes';

const colours = { text: '#111', muted: '#666', soft: '#aaa', paper: '#fff', accent: '#24b' };
const ink = () => colours;
const noWorker = () => { throw new Error('Places are complete, no worker is needed'); };
let sheet: Paper;
let view: ReturnType<typeof islandView> | undefined;
beforeEach(() => { sheet = paper(); });
afterEach(() => { view?.dispose(); view = undefined; sheet.close(); });

const silent = (): Worker => Object.assign(new EventTarget(), { onmessage: null, onmessageerror: null, onerror: null, terminate: vi.fn(), postMessage: vi.fn() });
const iterable = (value: unknown): value is Iterable<unknown> => !!value && typeof value === 'object' && Symbol.iterator in value;
/** Every word in a message; numbers in typed arrays are not words. */
const words = (value: unknown): string => ArrayBuffer.isView(value) ? '' : iterable(value) ? Array.from(value, words).join(' ')
  : value && typeof value === 'object' ? Object.values(value).map(words).join(' ') : String(value);
const message = (data: unknown) => new MessageEvent('message', { data: structuredClone(data) });
/** Runs the real worker module in this thread and keeps what was sent to it. */
function inline() {
  const sent: Array<string> = [];
  const worker = silent();
  const load = import('./islands.worker');
  const own = window.onmessage;
  vi.stubGlobal('postMessage', (data: unknown) => { const event = message(data); setTimeout(() => { worker.onmessage?.(event); }, 0); });
  worker.postMessage = (data: unknown) => {
    sent.push(words(data));
    const event = message(data);
    void load.then(() => { setTimeout(() => { if (!vi.mocked(worker.terminate).mock.calls.length) { window.onmessage?.(event); } }, 0); });
  };
  return { worker, sent, load, restore() { window.onmessage = own; } };
}

/** Opens a scene whose pages already have places. */
async function open(scene: Scene, options: Partial<IslandOptions> = {}, places = arrange(scene, { aspect: 1.4 }).places) {
  view = islandView(sheet.canvas, scene, { ink, reduced: true, places, worker: noWorker, ...options });
  await sheet.settle();
  const on = (id: string): Spot => { const at = must(places.get(id), 'place for ' + id), { x, y, k } = must(view).camera; return { x: at.x * k + x, y: at.y * k + y }; };
  return { view, places, on, scene };
}
const folders = (sizes: ReadonlyArray<number>, links: ReadonlyArray<Link> = [], extra: ReadonlyArray<Draft> = []) => sceneOf(graphOf([
  ...sizes.flatMap((size, f) => Array.from({ length: size }, (_, i): Draft => ({ id: `f${f}-${i}`, title: `Title ${f} ${i}`, folder_ids: ['f' + f] }))), ...extra,
], links), 'folder');
const near = (a: Spot, b: Spot) => Math.hypot(a.x - b.x, a.y - b.y);
const dotsAt = (spot: Spot) => sheet.dots().filter(dot => near(dot, spot) < 1.5);
const line = (a: Spot, b: Spot) => sheet.lines().find(({ points }) => {
  const from = must(points[0]), to = must(points.at(-1));
  return (near(from, a) < 14 && near(to, b) < 14) || (near(from, b) < 14 && near(to, a) < 14);
});
const overlaps = (texts: ReadonlyArray<Text>) => texts.flatMap((a, i) => texts.slice(i + 1).flatMap(b =>
  a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1 ? [a.text + ' × ' + b.text] : []));
const title = (name: string) => sheet.texts().find(({ text }) => text.startsWith(name) && !/^\d/.test(text.slice(name.length)));
const centre = (text: Text): Spot => ({ x: (text.left + text.right) / 2, y: (text.top + text.bottom) / 2 });
/** Zoom about the middle until the scale is just past the border between far and near. */
async function scaleTo(k: number) { must(view).zoom(k / must(view).camera.k); await sheet.settle(); expect(must(view).camera.k).toBeCloseTo(k, 5); }
const shown = (point: Spot, edge = 0) => point.x >= edge && point.y >= edge && point.x <= 900 - edge && point.y <= 640 - edge;

describe('from far', () => {
  const links = [
    ...Array.from({ length: 9 }, (_, i): Link => [`f0-${i}`, `f1-${i}`, 'connection']), ['f0-0', 'f2-0', 'connection'], ['f1-1', 'f2-1', 'connection'],
    ['f1-2', 'f2-2', 'connection'], ['f0-3', 'f2-3', 'text'],
  ] satisfies Array<Link>;
  const scene = folders([70, 61, 52], links);

  it('shows island names with their size and one counted line for two islands', async () => {
    const { on } = await open(scene);
    expect(must(view).camera.k).toBeLessThan(FAR);
    for (const [name, size] of [['F0', '70'], ['F1', '61'], ['F2', '52']] as const) {
      const own = must(title(name), 'title ' + name);
      expect(sheet.texts().some(text => new RegExp(`(^|\\D)${size}(\\D|$)`).test(text.text) && Math.abs(text.bottom - own.bottom) < 8 && text.left - own.right < 60)).toBe(true);
    }
    const counts = sheet.texts().map(text => text.text).filter(text => /^\d$/.test(text));
    expect(counts.sort()).toEqual(['1', '2', '9']);
    expect(sheet.texts().some(text => text.text.startsWith('Title'))).toBe(false);
    for (const [a, b] of links) { expect(line(on(a), on(b))).toBeUndefined(); }
    for (const id of ['f0-0', 'f1-5', 'f2-9']) { expect(dotsAt(on(id)).length).toBeGreaterThan(0); }
  });

  it('draws a thicker line for more connections, within limits', async () => {
    const many = Array.from({ length: 70 }, (_, i) => Array.from({ length: 12 }, (_unused, j): Link => [`f0-${i}`, `f1-${(i + j) % 61}`, 'connection'])).flat();
    const crowded = folders([70, 61, 52], [...many, ['f0-0', 'f2-0', 'connection'], ...Array.from({ length: 7 }, (_, i): Link => [`f1-${i}`, `f2-${i}`, 'connection'])]);
    const { places } = await open(crowded);
    const { outlines } = arrange(crowded, { aspect: 1.4, prior: places });
    const { x, y, k } = must(view).camera;
    const home = (spot: Spot) => [...outlines].find(([, outline]) => {
      const point = { x: (spot.x - x) / k, y: (spot.y - y) / k };
      const mid = outline.reduce((sum, corner) => ({ x: sum.x + corner.x / outline.length, y: sum.y + corner.y / outline.length }), { x: 0, y: 0 });
      return inside(outline.map(corner => ({ x: mid.x + (corner.x - mid.x) * 1.15, y: mid.y + (corner.y - mid.y) * 1.15 })), point);
    })?.[0];
    const width = (a: string, b: string) => Math.max(...sheet.lines().filter(({ points }) => {
      const ends = new Set([home(must(points[0])), home(must(points.at(-1)))]);
      return ends.has(a) && ends.has(b);
    }).map(stroke => stroke.width));
    const [one, seven, crowd] = [width('f0', 'f2'), width('f1', 'f2'), width('f0', 'f1')];
    expect(one).toBeGreaterThanOrEqual(1.4);
    expect(seven).toBeGreaterThan(one);
    expect(crowd).toBeGreaterThan(seven);
    expect(crowd).toBeLessThanOrEqual(10.1);
  });

  it('leads a line around an island that stands in its way', async () => {
    const row = folders([30, 30, 30], Array.from({ length: 5 }, (_, i): Link => [`f0-${i}`, `f2-${i}`, 'connection']));
    const places = new Map<string, Point>();
    row.islands.forEach((island, column) => island.pages.forEach((page, i) => places.set(page, { x: column * 700 + (i % 6) * 60, y: Math.floor(i / 6) * 60 })));
    // F1 stands exactly between F0 and F2.
    const { outlines } = arrange(row, { aspect: 1.4, prior: places });
    await open(row, {}, places);
    if (must(view).camera.k >= FAR) { await scaleTo(FAR - 0.05); }
    const { x, y, k } = must(view).camera;
    const wall = must(outlines.get('f1'));
    const long = sheet.lines().filter(({ points }) => near(must(points[0]), must(points.at(-1))) > 600 * k && points.length > 1);
    expect(long.length).toBeGreaterThan(0);
    for (const { points } of long) {
      expect(points.filter(point => inside(wall, { x: (point.x - x) / k, y: (point.y - y) / k }))).toEqual([]);
    }
  });
});

describe('from near', () => {
  const links = [['f0-0', 'f1-0', 'connection'], ['f0-0', 'f0-1', 'text'], ['f0-2', 's', 'connection'], ['f1-1', 'n', 'connection']] satisfies Array<Link>;
  const scene = folders([5, 4], links, [{ id: 's', title: 'Shared page', folder_ids: ['f0', 'f1'] }, { id: 'n', title: 'My note', kind: 'note', folder_ids: ['f1'] }]);

  it('shows every page, its name and each line', async () => {
    const { on, places } = await open(scene);
    if (must(view).camera.k < FAR) { await scaleTo(FAR + 0.02); }
    for (const id of places.keys()) { expect(dotsAt(on(id)).length, id).toBeGreaterThan(0); }
    for (const [a, b] of links) { expect(line(on(a), on(b)), a + '–' + b).toBeDefined(); }
    const texts = sheet.texts().map(text => text.text);
    expect(texts.filter(text => /^(Title|Shared page|My note)/.test(text)).length).toBeGreaterThanOrEqual(7);
    expect(texts.some(text => text.startsWith('F0'))).toBe(true);
    expect(texts).not.toContain('1');
  });

  it('draws a concept, a note and a page of two folders differently', async () => {
    const { on } = await open(scene);
    if (must(view).camera.k < FAR) { await scaleTo(FAR + 0.02); }
    const look = (id: string) => ({
      full: dotsAt(on(id)).some(dot => dot.filled && dot.style !== colours.paper),
      ring: dotsAt(on(id)).some(dot => !dot.filled && dot.style !== colours.paper),
    });
    expect(look('f0-3')).toEqual({ full: true, ring: false });
    expect(look('n')).toEqual({ full: false, ring: true });
    expect(look('s')).toEqual({ full: true, ring: true });
  });

  it('switches between the two pictures at one scale', async () => {
    const { on } = await open(scene);
    await scaleTo(FAR + 0.01);
    expect(line(on('f0-0'), on('f1-0'))).toBeDefined();
    await scaleTo(FAR - 0.01);
    expect(line(on('f0-0'), on('f1-0'))).toBeUndefined();
    expect(sheet.texts().some(text => text.text === '1')).toBe(true);
  });
});

describe('names and crowds', () => {
  it('shows a small library of several folders from far at first', async () => {
    const own = sceneOf(visible(library(3, { folders: 6, pages: 150 }), DEFAULT_LINES), 'folder');
    await open(own);
    expect(must(view).camera.k).toBeLessThan(FAR);
    expect(sheet.texts().some(text => /^\d+$/.test(text.text) && !own.islands.some(island => String(island.pages.length) === text.text))).toBe(true);
  });

  it('leaves out a page name rather than cover another page with it', async () => {
    const own = sceneOf(visible(library(3, { folders: 6, pages: 150 }), DEFAULT_LINES), 'folder');
    const { places, on } = await open(own);
    const names = new Set(own.graph.nodes.map(node => node.title.slice(0, 12)));
    for (const k of [FAR + 0.05, 1.2]) {
      await scaleTo(k);
      const spots = [...places.keys()].flatMap(id => shown(on(id)) ? [on(id)] : []);
      const covered = sheet.texts().filter(text => names.has(text.text.slice(0, 12)))
        .filter(text => spots.some(spot => spot.x > text.left && spot.x < text.right && spot.y > text.top + 2 && spot.y < text.bottom - 2));
      expect(covered.map(text => text.text), 'scale ' + k).toEqual([]);
    }
  });

  it('keeps the name of an island over that island when only a part of it is in view', async () => {
    const own = sceneOf(visible(library(3, { folders: 6, pages: 150 }), DEFAULT_LINES), 'folder');
    const { outlines, places } = arrange(own, { aspect: 1.4 });
    for (const island of own.islands) {
      const outline = must(outlines.get(island.id));
      const right = Math.max(...outline.map(point => point.x)), bottom = Math.max(...outline.map(point => point.y));
      for (const k of [0.7, 1.1]) {
        // Only the lower right part of this island is left in the corner under the buttons.
        await open(own, { view: { k, x: 230 - right * k, y: 170 - bottom * k } }, places);
        for (const other of own.islands) {
          const text = title(other.name);
          if (!text) { continue; }
          const xs = must(outlines.get(other.id)).map(point => point.x * k + must(view).camera.x);
          // The size of the island follows the name, so the middle of the name alone is a little to the left.
          expect(centre(text).x, other.name).toBeGreaterThan(Math.min(...xs) - 30);
          expect(centre(text).x, other.name).toBeLessThan(Math.max(...xs) + 30);
        }
        must(view).dispose();
      }
    }
  });

  it.each([{ folders: 3, pages: 40 }, { folders: 11, pages: 400 }, { folders: 40, pages: 900 }])('never puts one name on another with $pages pages in $folders folders', async size => {
    const scene = sceneOf(visible(library(9, size), DEFAULT_LINES), 'folder');
    await open(scene);
    expect(overlaps(sheet.texts())).toEqual([]);
    if (scene.islands.length <= 12) {
      for (const island of scene.islands) {
        const own = must(title(island.name), 'title ' + island.name);
        expect(shown({ x: own.left, y: own.top }) && shown({ x: own.right, y: own.bottom }), island.name).toBe(true);
      }
    }
    for (const k of [0.4, 0.6, 1, 1.8]) { await scaleTo(k); expect(overlaps(sheet.texts()), 'scale ' + k).toEqual([]); }
  });

  it('draws at most 1,500 points and shows the pages again when they fit', async () => {
    const scene = sceneOf(visible(library(4, { folders: 9, pages: 3200 }), DEFAULT_LINES), 'folder');
    const { places, on } = await open(scene);
    const points = () => new Set(sheet.dots().filter(dot => dot.filled).map(dot => dot.x.toFixed(1) + ' ' + dot.y.toFixed(1)));
    const seen = () => [...places.keys()].filter(id => shown(on(id)));
    expect(seen()).toHaveLength(scene.graph.nodes.length);
    expect(points().size).toBeLessThan(60);
    expect(scene.islands.every(island => title(island.name))).toBe(true);
    const chosen = must(scene.islands[2]?.pages[4]);
    must(view).select(chosen); await sheet.settle();
    expect(dotsAt(on(chosen)).length).toBeGreaterThan(0);
    must(view).select(null);
    await scaleTo(0.9);
    expect(seen().length).toBeGreaterThan(20);
    expect(seen().length).toBeLessThan(1500);
    for (const id of seen().filter(page => shown(on(page), 8))) { expect(dotsAt(on(id)).length, id).toBeGreaterThan(0); }
  });
});

describe('camera', () => {
  const scene = folders([12, 9, 7], [['f0-0', 'f1-0', 'connection']]);
  const all = (on: (id: string) => Spot, edge: number, width = 900, height = 640) => scene.graph.nodes.every(({ id }) => {
    const { x, y } = on(id);
    return x >= edge && y >= edge && x <= width - edge && y <= height - edge;
  });

  it('opens with everything in view, follows the window and comes back with Fit', async () => {
    const { on } = await open(scene);
    expect(all(on, 20)).toBe(true);
    sheet.resize(520, 700); await sheet.settle();
    expect(all(on, 20, 520, 700)).toBe(true);
    sheet.resize(900, 640); await sheet.settle();
    must(view).zoom(3); await sheet.settle();
    expect(all(on, 0)).toBe(false);
    const { k } = must(view).camera;
    sheet.resize(700, 640); await sheet.settle();
    expect(must(view).camera.k).toBeCloseTo(k);
    sheet.resize(900, 640); must(view).fit(); await sheet.settle();
    expect(all(on, 20)).toBe(true);
  });

  it('continues from the given view while the places are the same, otherwise shows everything', async () => {
    const { on, places } = await open(scene);
    expect(must(view).moved).toBe(false);
    must(view).zoom(2.2); await sheet.settle();
    expect(must(view).moved).toBe(true);
    const kept = { ...must(view).camera };
    must(view).dispose();
    await open(scene, { view: kept }, places);
    expect(must(view).camera).toEqual(kept);
    expect(must(view).moved).toBe(true);
    must(view).fit(); await sheet.settle();
    expect(must(view).moved).toBe(false);
    expect(all(on, 20)).toBe(true);
    must(view).dispose();
    await open(scene, { view: kept, worker: () => { throw new Error('No worker here'); } }, new Map());
    expect(must(view).moved).toBe(false);
  });

  it('fits a very large library too', async () => {
    const large = sceneOf(visible(library(6, { folders: 30, pages: 3000 }), DEFAULT_LINES), 'folder');
    const { on } = await open(large);
    expect(large.graph.nodes.filter(({ id }) => !shown(on(id), 20))).toEqual([]);
  });

  it('zooms about the middle, or about the pointer with Ctrl and the wheel', async () => {
    await open(scene);
    const under = (x: number, y: number) => ({ x: (x - must(view).camera.x) / must(view).camera.k, y: (y - must(view).camera.y) / must(view).camera.k });
    const before = under(450, 320), start = must(view).camera.k;
    must(view).zoom(1.25); await sheet.settle();
    expect(must(view).camera.k).toBeCloseTo(start * 1.25);
    expect(near(under(450, 320), before)).toBeLessThan(0.5);
    const corner = under(120, 90);
    sheet.wheel(120, 90, -30); await sheet.settle();
    expect(must(view).camera.k).toBeGreaterThan(start * 1.25);
    expect(near(under(120, 90), corner)).toBeLessThan(0.5);
    must(view).zoom(1000); await sheet.settle();
    expect(must(view).camera.k).toBeLessThanOrEqual(4);
  });

  it('zooms about the chosen page while it is in view, so it does not slip away', async () => {
    const { on } = await open(scene);
    must(view).select('f1-3'); await sheet.settle();
    const before = on('f1-3');
    expect(near(before, { x: 450, y: 320 })).toBeGreaterThan(40);
    must(view).zoom(1.8); await sheet.settle();
    expect(near(on('f1-3'), before)).toBeLessThan(0.5);
    must(view).select(null);
    const middle = { x: (450 - must(view).camera.x) / must(view).camera.k, y: 0 };
    must(view).zoom(1.2); await sheet.settle();
    expect((450 - must(view).camera.x) / must(view).camera.k).toBeCloseTo(middle.x, 3);
  });

  it('moves with the sheet and does not choose anything on the way', async () => {
    const onSelect = vi.fn(), onIsland = vi.fn();
    const { on } = await open(scene, { onSelect, onIsland });
    const from = on('f0-3'), { x, y, k } = must(view).camera;
    sheet.pointer('down', from.x, from.y); sheet.pointer('move', from.x + 60, from.y + 25); sheet.pointer('move', from.x + 90, from.y + 40); sheet.pointer('up', from.x + 90, from.y + 40);
    await sheet.settle();
    expect(must(view).camera).toMatchObject({ k, x: expect.closeTo(x + 90, 0), y: expect.closeTo(y + 40, 0) });
    expect(onSelect).not.toHaveBeenCalled();
    expect(onIsland).not.toHaveBeenCalled();
  });
});

describe('choosing', () => {
  const scene = folders([14, 11, 8], [['f0-0', 'f0-1', 'text'], ['f0-0', 'f1-0', 'connection'], ['f0-0', 'f0-2', 'text'], ['f0-2', 'f0-5', 'text']]);

  it('tells a page, an island name and an empty place apart', async () => {
    const onSelect = vi.fn(), onOpen = vi.fn(), onIsland = vi.fn();
    const { on } = await open(scene, { onSelect, onOpen, onIsland });
    const page = on('f1-4');
    sheet.click(page.x, page.y); await sheet.settle();
    expect(onSelect.mock.calls).toEqual([['f1-4']]);
    sheet.doubleClick(page.x, page.y); await sheet.settle();
    expect(onOpen.mock.calls).toEqual([['f1-4']]);
    onSelect.mockClear();
    const name = centre(must(title('F2')));
    sheet.click(name.x, name.y); await sheet.settle();
    expect(onIsland.mock.calls).toEqual([['f2']]);
    expect(onSelect.mock.calls.flat().filter(Boolean)).toEqual([]);
    onSelect.mockClear();
    sheet.click(4, 4); await sheet.settle();
    expect(onSelect.mock.calls).toEqual([[null]]);
    expect(onIsland).toHaveBeenCalledOnce();
  });

  it('keeps the chosen page and its neighbours bright and fades the rest', async () => {
    const { on } = await open(scene);
    const strength = (id: string) => Math.max(0, ...dotsAt(on(id)).filter(dot => dot.style !== colours.paper).map(dot => dot.alpha * (dot.style === colours.soft ? 0.4 : 1)));
    const { k } = must(view).camera;
    must(view).select('f0-0'); await sheet.settle();
    expect(must(view).camera.k).toBeCloseTo(k);
    for (const id of ['f0-0', 'f0-1', 'f0-2', 'f1-0']) { expect(strength(id), id).toBeGreaterThan(0.8); }
    for (const id of ['f0-5', 'f1-3', 'f2-2']) { expect(strength(id), id).toBeLessThan(0.5); }
    expect(sheet.texts().some(text => text.text.startsWith('Title 0 0') && text.alpha > 0.8)).toBe(true);
    must(view).select(null); await sheet.settle();
    expect(strength('f2-2')).toBeGreaterThan(0.8);
    must(view).select('no such page'); await sheet.settle();
    expect(strength('f2-2')).toBeGreaterThan(0.8);
  });

  it('brings a page chosen by name into view without changing the zoom', async () => {
    const { on } = await open(scene);
    must(view).zoom(2.4 / must(view).camera.k); await sheet.settle();
    const away = must(scene.graph.nodes.find(({ id }) => !shown(on(id))));
    must(view).select(away.id); await sheet.settle();
    expect(must(view).camera.k).toBeCloseTo(2.4);
    expect(shown(on(away.id), 20)).toBe(true);
  });

  it('keeps the zoom and the chosen page when its card takes a part of the width', async () => {
    const { on } = await open(scene);
    const right = scene.graph.nodes.map(({ id }) => id).reduce((a, b) => on(a).x > on(b).x ? a : b);
    const { k } = must(view).camera;
    must(view).select(right);
    sheet.resize(560, 640); await sheet.settle();
    expect(must(view).camera.k).toBeCloseTo(k);
    expect(on(right).x).toBeLessThan(550);
    expect(on(right).x).toBeGreaterThan(10);
  });

  it('gives the arrow keys the most connected pages first', async () => {
    await open(scene);
    const degree = new Map(scene.graph.nodes.map(node => [node.id, node.degree]));
    const order = must(view).order.map(id => must(degree.get(id)));
    expect([...must(view).order].sort((a, b) => a.localeCompare(b))).toEqual([...degree.keys()].sort((a, b) => a.localeCompare(b)));
    expect(order).toEqual([...order].sort((a, b) => b - a));
  });
});

describe('work behind the sheet', () => {
  const scene = sceneOf(visible(library(12, { folders: 5, pages: 120 }), DEFAULT_LINES), 'folder');
  it('arranges new pages in a worker, saves the places once and then needs no worker', async () => {
    const { worker, sent, load, restore } = inline();
    const onRest = vi.fn<(places: ReadonlyMap<string, Point>) => void>();
    try {
      await load;
      const make = vi.fn(() => worker);
      view = islandView(sheet.canvas, scene, { ink, reduced: true, worker: make, onRest });
      for (let i = 0; i < 30 && !onRest.mock.calls.length; i += 1) { await sheet.settle(500); }
      await sheet.settle();
      expect(make).toHaveBeenCalledOnce();
      expect(onRest).toHaveBeenCalledOnce();
      const places = must(onRest.mock.calls[0]?.[0]);
      const { outlines } = arrange(scene, { aspect: 1.4, prior: places });
      expect(problems(scene, { places: new Map(places), outlines })).toEqual([]);
      expect(sent.join(' ')).not.toMatch(/Page|p\d|F\d|f\d/);
      expect(scene.islands.every(island => title(island.name))).toBe(true);
      expect(sheet.pending).toBe(0);
      view.dispose();
      const second = vi.fn(silent);
      await open(scene, { worker: second, onRest }, new Map(places));
      expect(second).not.toHaveBeenCalled();
      expect(onRest).toHaveBeenCalledOnce();
    } finally { restore(); }
  });

  it('rests completely while nothing changes', async () => {
    await open(scene, { reduced: false });
    expect(sheet.pending).toBe(0);
    must(view).zoom(1.3); expect(sheet.pending).toBeGreaterThan(0);
    await sheet.settle();
    expect(sheet.pending).toBe(0);
  });

  it('draws at once with reduced motion', async () => {
    await open(scene);
    const { k } = must(view).camera;
    must(view).zoom(1.5); await sheet.settle(40);
    expect(must(view).camera.k).toBeCloseTo(k * 1.5);
    must(view).fit(); await sheet.settle(40);
    expect(must(view).camera.k).toBeCloseTo(k);
  });

  it('takes new colours on repaint', async () => {
    let now = colours;
    await open(scene, { ink: () => now });
    now = { ...colours, text: '#eee', paper: '#000' };
    must(view).repaint(); await sheet.settle();
    expect(sheet.texts().some(text => text.style === '#eee')).toBe(true);
    expect([...sheet.texts(), ...sheet.dots()].some(mark => mark.style === '#111')).toBe(false);
  });

  it('frees the canvas, the worker and the listeners on exit', async () => {
    const onSelect = vi.fn(), worker = silent();
    const current = islandView(sheet.canvas, scene, { ink, reduced: true, worker: () => worker, onSelect });
    await sheet.settle(100);
    current.dispose();
    expect(worker.terminate).toHaveBeenCalled();
    expect(sheet.canvas.width).toBe(0);
    expect(sheet.pending).toBe(0);
    sheet.click(300, 300);
    sheet.resize(500, 500);
    await sheet.settle();
    expect(onSelect).not.toHaveBeenCalled();
    expect(sheet.canvas.width).toBe(0);
  });

  it('stays usable when the worker fails', async () => {
    const broken = silent();
    const small = folders([4, 3]);
    view = islandView(sheet.canvas, small, { ink, reduced: true, worker: () => broken });
    await sheet.settle(100);
    broken.onerror?.(new ErrorEvent('error'));
    await sheet.settle();
    expect(title('F0')).toBeDefined();
    expect(sheet.pending).toBe(0);
  });
});
