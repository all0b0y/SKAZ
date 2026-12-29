import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { atlasOf } from './atlas';
import type { Atlas, By, Hit } from './atlas';
import { arrange } from './islands';
import type { Point } from './islands';
import { mapView } from './mapView';
import type { MapOptions } from './mapView';
import { DEFAULT_LINES, visible } from './scene';
import { paper } from './testCanvas';
import type { Paper, Spot, Text } from './testCanvas';
import { graphOf, inside, library, must, problems } from './testScenes';
import type { Draft, Link, Size } from './testScenes';

const colours = { text: '#111', muted: '#666', soft: '#aaa', paper: '#fff', accent: '#24b' };
const ink = () => colours;
const noWorker = () => { throw new Error('Places are complete, no worker is needed'); };
let sheet: Paper;
let view: ReturnType<typeof mapView> | undefined;
beforeEach(() => { sheet = paper(); });
afterEach(() => { view?.dispose(); view = undefined; sheet.close(); });
const own = () => must(view);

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
  const before = window.onmessage;
  vi.stubGlobal('postMessage', (data: unknown) => { const event = message(data); setTimeout(() => { worker.onmessage?.(event); }, 0); });
  worker.postMessage = (data: unknown) => {
    sent.push(words(data));
    const event = message(data);
    void load.then(() => { setTimeout(() => { if (!vi.mocked(worker.terminate).mock.calls.length) { window.onmessage?.(event); } }, 0); });
  };
  return { worker, sent, load, restore() { window.onmessage = before; } };
}

/** From the graph to the screen and back. */
const at = (point: Point): Spot => { const { x, y, k } = own().camera; return { x: point.x * k + x, y: point.y * k + y }; };
const under = (x: number, y: number) => ({ x: (x - own().camera.x) / own().camera.k, y: (y - own().camera.y) / own().camera.k });
/** Drags the sheet by 90 pixels and lets it go while it moves. */
async function throwIt() {
  const { x } = own().camera;
  sheet.pointer('down', 200, 300);
  for (let i = 1; i <= 6; i += 1) { await sheet.settle(16); sheet.pointer('move', 200 + i * 15, 300, { buttons: 1 }); }
  sheet.pointer('up', 290, 300);
  await sheet.settle();
  return own().camera.x - x;
}

/** Opens a map whose pages already have places. */
async function open(atlas: Atlas, options: Partial<MapOptions> = {}, places: ReadonlyMap<string, Point> = arrange(atlas, { aspect: 1.4 }).places) {
  view = mapView(sheet.canvas, atlas, { ink, reduced: true, places, worker: noWorker, ...options });
  await sheet.settle();
  return { places, at, on: (id: string) => at(must(places.get(id), 'place for ' + id)), ground: arrange(atlas, { aspect: 1.4, prior: places }) };
}
const folders = (sizes: ReadonlyArray<number>, links: ReadonlyArray<Link> = [], extra: ReadonlyArray<Draft> = []) => atlasOf(graphOf([
  ...sizes.flatMap((size, f) => Array.from({ length: size }, (_, i): Draft => ({ id: `f${f}-${i}`, title: `Title ${f} ${i}`, folder_ids: ['f' + f] }))), ...extra,
], links), 'folder');
const sample = (seed: number, size: Size, by: By = 'folder') => atlasOf(visible(library(seed, size), DEFAULT_LINES), by);
const near = (a: Spot, b: Spot) => Math.hypot(a.x - b.x, a.y - b.y);
const dotsAt = (spot: Spot) => sheet.dots().filter(dot => near(dot, spot) < 1.5);
/** Lines that lead from one place to another; an outline comes back to its start. */
const routes = () => sheet.lines().filter(({ points }) => near(must(points[0]), must(points.at(-1))) > 2);
const line = (a: Spot, b: Spot) => routes().find(({ points }) => {
  const from = must(points[0]), to = must(points.at(-1));
  return (near(from, a) < 14 && near(to, b) < 14) || (near(from, b) < 14 && near(to, a) < 14);
});
const overlaps = (texts: ReadonlyArray<Text>) => texts.flatMap((a, i) => texts.slice(i + 1).flatMap(b =>
  a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1 ? [a.text + ' × ' + b.text] : []));
const seen = () => sheet.texts().filter(text => text.right > 0 && text.left < sheet.canvas.width && text.bottom > 0 && text.top < sheet.canvas.height);
const title = (name: string) => seen().find(({ text }) => text === name);
const centre = (text: Text): Spot => ({ x: (text.left + text.right) / 2, y: (text.top + text.bottom) / 2 });
const counts = () => seen().map(text => text.text).filter(text => /^\d+$/.test(text)).sort();
/** Zoom about the middle until the scale is exactly this. */
async function scaleTo(k: number) { own().zoom(k / own().camera.k); await sheet.settle(); expect(own().camera.k).toBeCloseTo(k, 5); }
const shown = (point: Spot, edge = 0) => point.x >= edge && point.y >= edge && point.x <= 900 - edge && point.y <= 640 - edge;
const group = (atlas: Atlas, page: string): Hit => ({ kind: 'group', id: must(atlas.home.get(page)) });

describe('the whole library', () => {
  const links = [
    ...Array.from({ length: 9 }, (_, i): Link => [`f0-${i}`, `f1-${i}`, 'connection']), ['f0-0', 'f2-0', 'connection'], ['f0-3', 'f2-3', 'connection'],
    ['f1-2', 'f2-2', 'connection'], ['f0-4', 'f2-3', 'text'],
  ] satisfies Array<Link>;
  const atlas = folders([70, 61, 52], links);

  it('shows every folder with its name and size, and one line for a folder', async () => {
    const { on } = await open(atlas);
    for (const [name, size] of [['F0', '70'], ['F1', '61'], ['F2', '52']] as const) {
      const text = must(title(name), 'title ' + name);
      expect(seen().some(other => other.text === size && Math.abs(other.bottom - text.bottom) < 8 && other.left >= text.right && other.left - text.right < 20), name).toBe(true);
    }
    // F0 and F1 have most links with each other, F2 has most with F0.
    expect(routes()).toHaveLength(2);
    for (const [a, b] of links) { expect(line(on(a), on(b))).toBeUndefined(); }
    expect(seen().some(text => text.text.startsWith('Title'))).toBe(false);
  });

  it('draws the edge of a folder as one smooth curve, without a corner or a cut where it closes', async () => {
    await open(folders([3, 2, 12]));
    const edges = sheet.lines().filter(({ points }) => near(must(points[0]), must(points.at(-1))) <= 2 && points.length > 24);
    expect(edges).toHaveLength(3);
    for (const { points } of edges) {
      const around = points.filter((point, i) => i === 0 || near(point, must(points[i - 1])) > 0.01);
      const turns = around.slice(1).map((point, i) => {
        const next = around[i + 2] ?? must(around[1]), from = must(around[i]);
        const turn = Math.atan2(next.y - point.y, next.x - point.x) - Math.atan2(point.y - from.y, point.x - from.x);
        return Math.abs(Math.atan2(Math.sin(turn), Math.cos(turn)));
      });
      expect(Math.max(...turns)).toBeLessThan(0.4);
    }
  });

  it('shows all lines of the chosen folder and says how many links each stands for', async () => {
    await open(atlas);
    const rest = counts();
    own().select({ kind: 'area', id: 'f2' }); await sheet.settle();
    expect(routes()).toHaveLength(2);
    expect(counts().length - rest.length).toBe(2);
    expect(counts()).toEqual([...rest, '1', '2'].sort());
    own().select({ kind: 'area', id: 'f0' }); await sheet.settle();
    expect(counts()).toEqual([...rest, '2', '9'].sort());
    const [thin, thick] = routes().map(stroke => stroke.width).sort((a, b) => a - b);
    expect(must(thick)).toBeGreaterThan(must(thin) * 1.5);
    own().select(null); await sheet.settle();
    expect(counts()).toEqual(rest);
  });

  it('leads a line around a folder that stands in its way', async () => {
    const row = folders([30, 30, 30], Array.from({ length: 5 }, (_, i): Link => [`f0-${i}`, `f2-${i}`, 'connection']));
    const places = new Map<string, Point>();
    // F1 stands exactly between F0 and F2.
    for (let f = 0; f < 3; f += 1) { for (let i = 0; i < 30; i += 1) { places.set(`f${f}-${i}`, { x: f * 700 + (i % 6) * 60, y: Math.floor(i / 6) * 60 }); } }
    const { ground } = await open(row, {}, places);
    const { x, y, k } = own().camera, wall = must(ground.outlines.get('f1'));
    const long = routes().filter(({ points }) => near(must(points[0]), must(points.at(-1))) > 600 * k);
    expect(long).toHaveLength(1);
    for (const { points } of long) { expect(points.filter(point => inside(wall, { x: (point.x - x) / k, y: (point.y - y) / k }))).toEqual([]); }
  });

  it('shows the strongest links of a chosen theme, ten at most', async () => {
    const many = folders(Array.from({ length: 14 }, () => 20), Array.from({ length: 13 }, (_, f) => Array.from({ length: f + 1 }, (_unused, i): Link => [`f0-${i}`, `f${f + 1}-${i}`, 'connection'])).flat());
    const { ground, at } = await open(many);
    own().select(group(many, 'f0-0')); await sheet.settle();
    expect(routes()).toHaveLength(10);
    const from = must(ground.circles.get(must(many.home.get('f0-0'))));
    const joined = (f: number) => {
      const to = must(ground.circles.get(must(many.home.get(`f${f}-0`))));
      return routes().some(({ points }) => near(must(points.at(-1)), at(to)) < to.r * own().camera.k + 2 && near(must(points[0]), at(from)) < from.r * own().camera.k + 2);
    };
    expect(joined(13)).toBe(true);
    expect(joined(1)).toBe(false);
  });

  it('draws every page at every scale, also in a crowd', async () => {
    const crowd = sample(4, { folders: 9, pages: 3200, themes: 5 });
    const { places, on } = await open(crowd);
    for (const k of [own().camera.k, 0.3, 0.8, 2]) {
      await scaleTo(k);
      const spots = new Set(sheet.dots().map(dot => dot.x.toFixed(1) + ' ' + dot.y.toFixed(1)));
      const missing = [...places.keys()].filter(id => { const spot = on(id); return shown(spot) && !spots.has(spot.x.toFixed(1) + ' ' + spot.y.toFixed(1)); });
      expect(missing, 'scale ' + k).toEqual([]);
    }
  });
});

describe('closer', () => {
  const links = [['f0-0', 'f1-0', 'connection'], ['f0-0', 'f0-1', 'text'], ['f0-2', 's', 'connection'], ['f1-1', 'n', 'connection']] satisfies Array<Link>;
  const atlas = folders([5, 4], links, [{ id: 's', title: 'Shared page', folder_ids: ['f0', 'f1'] }, { id: 'n', title: 'My note', kind: 'note', folder_ids: ['f1'] }]);

  it('names the pages and joins those of one theme', async () => {
    const { on } = await open(atlas);
    await scaleTo(1);
    expect(seen().filter(({ text }) => /^(Title|Shared page|My note)/.test(text)).length).toBeGreaterThanOrEqual(7);
    expect(line(on('f0-0'), on('f0-1'))).toBeDefined();
    expect(line(on('f0-0'), on('f1-0'))).toBeUndefined();
    own().select({ kind: 'page', id: 'f0-0' }); await sheet.settle();
    expect(line(on('f0-0'), on('f0-1'))).toBeDefined();
    expect(line(on('f0-0'), on('f1-0'))).toBeDefined();
    expect(line(on('f1-1'), on('n'))).toBeUndefined();
  });

  it('draws a concept, a note and a page of two folders differently', async () => {
    const { on } = await open(atlas);
    await scaleTo(1);
    const look = (id: string) => ({
      full: dotsAt(on(id)).some(dot => dot.filled && dot.style !== colours.paper),
      ring: dotsAt(on(id)).some(dot => !dot.filled && dot.style !== colours.paper),
    });
    expect(look('f0-3')).toEqual({ full: true, ring: false });
    expect(look('n')).toEqual({ full: false, ring: true });
    expect(look('s')).toEqual({ full: true, ring: true });
  });

  it.each([
    { folders: 3, pages: 40, themes: 3 }, { folders: 11, pages: 400, themes: 4 }, { folders: 40, pages: 900, themes: 3 }, { folders: 1, pages: 600, loose: 0, themes: 20 },
  ] satisfies Array<Size>)('never puts one name on another with $pages pages in $folders folders', async size => {
    const many = sample(9, size, size.folders === 1 ? 'theme' : 'folder');
    await open(many);
    expect(overlaps(seen())).toEqual([]);
    if (many.whole && many.areas.length <= 12) {
      for (const { name } of many.areas) {
        const text = must(title(name), 'title ' + name);
        expect(shown({ x: text.left, y: text.top }) && shown({ x: text.right, y: text.bottom }), name).toBe(true);
      }
    }
    for (const k of [0.4, 0.6, 1, 1.8]) { await scaleTo(k); expect(overlaps(seen()), 'scale ' + k).toEqual([]); }
    own().select({ kind: 'page', id: must(many.graph.nodes[3]).id }); await sheet.settle();
    expect(overlaps(seen())).toEqual([]);
  });

  it('leaves out a page name rather than cover another page with it', async () => {
    const many = sample(3, { folders: 6, pages: 150, themes: 2 });
    const { places, on } = await open(many);
    const names = new Set(many.graph.nodes.map(node => node.title));
    for (const k of [0.8, 1.2]) {
      await scaleTo(k);
      const spots = [...places.keys()].flatMap(id => shown(on(id)) ? [on(id)] : []);
      const covered = seen().filter(text => names.has(text.text) && spots.some(spot => spot.x > text.left && spot.x < text.right && spot.y > text.top + 2 && spot.y < text.bottom - 2));
      expect(covered.map(text => text.text), 'scale ' + k).toEqual([]);
    }
  });

  it('keeps the name of a folder on the sheet while only a part of the folder is there', async () => {
    const many = sample(3, { folders: 6, pages: 300, themes: 2 });
    const { outlines, places } = arrange(many, { aspect: 1.4 });
    for (const area of many.areas) {
      const outline = must(outlines.get(area.id));
      const right = Math.max(...outline.map(point => point.x)), bottom = Math.max(...outline.map(point => point.y));
      // Only the lower right part of this folder is left under the buttons.
      const { at } = await open(many, { view: { k: 0.7, x: 330 - right * 0.7, y: 260 - bottom * 0.7 } }, places);
      const text = must(title(area.name), 'title ' + area.name);
      expect(shown({ x: text.left, y: text.top }) && shown({ x: text.right, y: text.bottom }), area.name).toBe(true);
      expect(centre(text).x).toBeLessThan(at({ x: right, y: bottom }).x + 30);
      own().dispose();
    }
  });
});

describe('camera', () => {
  const atlas = folders([12, 9, 7], [['f0-0', 'f1-0', 'connection']]);
  const all = (on: (id: string) => Spot, edge: number, width = 900, height = 640) => atlas.graph.nodes.every(({ id }) => {
    const { x, y } = on(id);
    return x >= edge && y >= edge && x <= width - edge && y <= height - edge;
  });

  it('opens with everything in view, follows the window and comes back with Fit', async () => {
    const { on } = await open(atlas);
    expect(all(on, 20)).toBe(true);
    sheet.resize(520, 700); await sheet.settle();
    expect(all(on, 20, 520, 700)).toBe(true);
    sheet.resize(900, 640); await sheet.settle();
    own().zoom(3); await sheet.settle();
    expect(all(on, 0)).toBe(false);
    const { k } = own().camera;
    sheet.resize(700, 640); await sheet.settle();
    expect(own().camera.k).toBeCloseTo(k);
    sheet.resize(900, 640); own().fit(); await sheet.settle();
    expect(all(on, 20)).toBe(true);
  });

  it('continues from the given view while the places are the same, otherwise shows everything', async () => {
    const { on, places } = await open(atlas);
    expect(own().moved).toBe(false);
    own().zoom(2.2); await sheet.settle();
    expect(own().moved).toBe(true);
    const kept = { ...own().camera };
    own().dispose();
    await open(atlas, { view: kept }, places);
    expect(own().camera).toEqual(kept);
    expect(own().moved).toBe(true);
    own().fit(); await sheet.settle();
    expect(own().moved).toBe(false);
    expect(all(on, 20)).toBe(true);
    own().dispose();
    await open(atlas, { view: kept, worker: () => { throw new Error('No worker here'); } }, new Map());
    expect(own().moved).toBe(false);
  });

  it('fits a very large library too', async () => {
    const large = sample(6, { folders: 30, pages: 3000, themes: 4 });
    const { on } = await open(large);
    expect(large.graph.nodes.filter(({ id }) => !shown(on(id), 20))).toEqual([]);
  });

  it('zooms about the middle with a button and about the pointer with a pinch or the wheel of a mouse', async () => {
    await open(atlas);
    const start = own().camera.k, middle = under(450, 320);
    own().zoom(1.25); await sheet.settle();
    expect(own().camera.k).toBeCloseTo(start * 1.25);
    expect(near(under(450, 320), middle)).toBeLessThan(0.5);
    for (const more of [{ ctrlKey: true }, { metaKey: true }, { deltaY: -4, wheelDeltaY: 120 }, { deltaMode: 1, deltaY: -3 }]) {
      const { k } = own().camera, corner = under(420, 300);
      expect(sheet.wheel(420, 300, -30, more)).toBe(true);
      await sheet.settle();
      expect(own().camera.k, JSON.stringify(more)).toBeGreaterThan(k * 1.005);
      expect(near(under(420, 300), corner)).toBeLessThan(0.5);
    }
    own().zoom(1000); await sheet.settle();
    expect(own().camera.k).toBeLessThanOrEqual(4);
  });

  it('moves with two fingers and with the pointer, and chooses nothing on the way', async () => {
    const onSelect = vi.fn();
    const { on } = await open(atlas, { onSelect });
    const { x, y, k } = own().camera;
    expect(sheet.wheel(300, 300, 24, { deltaX: 10 })).toBe(true);
    await sheet.settle();
    expect(own().camera).toEqual({ k, x: x - 10, y: y - 24 });
    const from = on('f0-3');
    sheet.pointer('down', from.x, from.y); sheet.pointer('move', from.x + 60, from.y + 25); sheet.pointer('move', from.x + 90, from.y + 40); sheet.pointer('up', from.x + 90, from.y + 40);
    await sheet.settle();
    expect(own().camera).toMatchObject({ k, x: expect.closeTo(x + 80, 0), y: expect.closeTo(y + 16, 0) });
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('glides on after a throw, stops where the pointer held it, and does not glide with reduced motion', async () => {
    await open(atlas, { reduced: false });
    expect(await throwIt()).toBeGreaterThan(150);
    own().dispose();
    await open(atlas);
    expect(await throwIt()).toBeCloseTo(90, 0);
    own().dispose();
    await open(atlas, { reduced: false });
    const { x } = own().camera;
    sheet.pointer('down', 200, 300); await sheet.settle(16); sheet.pointer('move', 290, 300, { buttons: 1 }); await sheet.settle(400); sheet.pointer('up', 290, 300);
    await sheet.settle();
    expect(own().camera.x - x).toBeCloseTo(90, 0);
  });

  it('cannot lose the map', async () => {
    const { on } = await open(atlas);
    for (const [deltaX, deltaY] of [[9000, 0], [-20_000, 0], [0, 9000], [0, -20_000]] as const) {
      sheet.wheel(300, 300, deltaY, { deltaX }); await sheet.settle();
      expect(atlas.graph.nodes.some(({ id }) => shown(on(id))), deltaX + ' ' + deltaY).toBe(true);
    }
  });

  it('zooms about the chosen page while it is in view, so it does not slip away', async () => {
    const { on } = await open(atlas);
    own().select({ kind: 'page', id: 'f1-3' }); await sheet.settle();
    const before = on('f1-3');
    expect(near(before, { x: 450, y: 320 })).toBeGreaterThan(40);
    own().zoom(1.8); await sheet.settle();
    expect(near(on('f1-3'), before)).toBeLessThan(0.5);
    own().select(null);
    const middle = under(450, 320);
    own().zoom(1.2); await sheet.settle();
    expect(near(under(450, 320), middle)).toBeLessThan(0.5);
  });

  it('adds up quick presses of a button', async () => {
    await open(atlas, { reduced: false });
    const { k } = own().camera;
    own().zoom(1.25); await sheet.settle(30); own().zoom(1.25); await sheet.settle(30); own().zoom(1.25);
    await sheet.settle();
    expect(own().camera.k).toBeCloseTo(k * 1.25 ** 3);
  });

  it('comes twice as near after a double click on an empty place', async () => {
    await open(atlas);
    const { k } = own().camera, corner = under(3, 636);
    sheet.click(3, 636); sheet.doubleClick(3, 636); await sheet.settle();
    expect(own().camera.k).toBeCloseTo(k * 2);
    expect(near(under(3, 636), corner)).toBeLessThan(0.5);
  });

  it('shows the small map only for a part of the sheet and jumps where it is pressed', async () => {
    const small = document.createElement('div');
    const { ground, at } = await open(sample(6, { folders: 8, pages: 700, themes: 3 }), { small });
    expect(small.hidden).toBe(true);
    await scaleTo(own().camera.k * 3);
    expect(small.hidden).toBe(false);
    const press = (type: string, x: number, y: number) => small.dispatchEvent(new MouseEvent('pointer' + type, { clientX: x, clientY: y, bubbles: true, buttons: 1 }));
    const points = [...ground.places.values()], left = points.reduce((a, b) => a.x < b.x ? a : b), right = points.reduce((a, b) => a.x > b.x ? a : b);
    press('down', 4, 60); press('up', 4, 60); await sheet.settle();
    expect(at(left).x).toBeGreaterThan(200);
    press('down', 84, 60); press('move', 164, 60); press('up', 164, 60); await sheet.settle();
    expect(at(right).x).toBeLessThan(700);
    sheet.resize(500, 640); await sheet.settle();
    expect(small.hidden).toBe(true);
    own().dispose();
    expect(small.childElementCount).toBe(0);
  });
});

describe('choosing', () => {
  const atlas = folders([14, 11, 8], [['f0-0', 'f0-1', 'text'], ['f0-0', 'f1-0', 'connection'], ['f0-0', 'f0-2', 'text'], ['f0-2', 'f0-5', 'text']]);
  /** A place in a folder with neither a circle nor a name on it. */
  const gap = (ground: ReturnType<typeof arrange>, id: string, at: (point: Point) => Spot) => {
    const outline = must(ground.outlines.get(id)), circles = atlas.areas.flatMap(area => area.groups.map(item => must(ground.circles.get(item.id))));
    // A corner of the outline, pulled a little inside, lies in the folder and outside its circles.
    const mid = { x: outline.reduce((sum, p) => sum + p.x, 0) / outline.length, y: outline.reduce((sum, p) => sum + p.y, 0) / outline.length };
    return must(outline.map(p => ({ x: mid.x + (p.x - mid.x) * 0.97, y: mid.y + (p.y - mid.y) * 0.97 })).find(p => {
      const { x, y } = at(p);
      return circles.every(circle => near(circle, p) > circle.r + 1) && seen().every(text => x < text.left - 6 || x > text.right + 6 || y < text.top - 6 || y > text.bottom + 6);
    }));
  };

  it('tells a page, a theme, a folder and an empty place apart and leaves the sheet where it is', async () => {
    const onSelect = vi.fn();
    const { on, at, ground } = await open(atlas, { onSelect });
    await scaleTo(0.8);
    const before = { ...own().camera };
    const press = async (spot: Spot) => { onSelect.mockClear(); sheet.click(spot.x, spot.y); await sheet.settle(); return onSelect.mock.calls; };
    expect(await press(on('f1-4'))).toEqual([[{ kind: 'page', id: 'f1-4' }]]);
    const circle = must(ground.circles.get(must(atlas.home.get('f1-4'))));
    expect(await press(at({ x: circle.x + circle.r - 3, y: circle.y }))).toEqual([[group(atlas, 'f1-4')]]);
    expect(await press(at(gap(ground, 'f0', at)))).toEqual([[{ kind: 'area', id: 'f0' }]]);
    expect(await press(centre(must(title('F2'))))).toEqual([[{ kind: 'area', id: 'f2' }]]);
    expect(await press({ x: 3, y: 636 })).toEqual([[null]]);
    expect(own().camera).toEqual(before);
    await scaleTo(0.2);
    expect(await press(on('f1-4'))).toEqual([[group(atlas, 'f1-4')]]);
  });

  it('goes inside with a double click: to the links of a page, closer to a theme', async () => {
    const onOpen = vi.fn();
    const { on, ground } = await open(atlas, { onOpen });
    const page = on('f1-4');
    sheet.click(page.x, page.y); sheet.doubleClick(page.x, page.y); await sheet.settle();
    expect(onOpen.mock.calls).toEqual([['f1-4']]);
    await scaleTo(0.2);
    const theme = on('f2-4');
    sheet.click(theme.x, theme.y); sheet.doubleClick(theme.x, theme.y); await sheet.settle();
    expect(onOpen).toHaveBeenCalledOnce();
    const circle = must(ground.circles.get(must(atlas.home.get('f2-4'))));
    expect(own().camera.k).toBeGreaterThan(0.6);
    expect(near({ x: circle.x * own().camera.k + own().camera.x, y: circle.y * own().camera.k + own().camera.y }, { x: 450, y: 320 })).toBeLessThan(40);
    own().open({ kind: 'page', id: 'f0-1' });
    expect(onOpen.mock.calls.at(-1)).toEqual(['f0-1']);
  });

  it('keeps the chosen page and its neighbours bright and fades the rest', async () => {
    const { on } = await open(atlas);
    const strength = (id: string) => Math.max(0, ...dotsAt(on(id)).filter(dot => dot.style !== colours.paper).map(dot => dot.alpha));
    const { k } = own().camera;
    own().select({ kind: 'page', id: 'f0-0' }); await sheet.settle();
    expect(own().camera.k).toBeCloseTo(k);
    for (const id of ['f0-0', 'f0-1', 'f0-2', 'f1-0']) { expect(strength(id), id).toBeGreaterThan(0.8); }
    for (const id of ['f0-5', 'f1-3', 'f2-2']) { expect(strength(id), id).toBeLessThan(0.5); }
    expect(seen().some(text => text.text.startsWith('Title 0 0') && text.alpha > 0.8)).toBe(true);
    own().select(null); await sheet.settle();
    expect(strength('f2-2')).toBeGreaterThan(0.7);
    own().select({ kind: 'page', id: 'no such page' }); await sheet.settle();
    expect(strength('f2-2')).toBeGreaterThan(0.7);
  });

  it('brings a page chosen in the list into view, and nearer when the pages are too small to tell apart', async () => {
    const { on } = await open(atlas);
    await scaleTo(2.4);
    const away = must(atlas.graph.nodes.find(({ id }) => !shown(on(id))));
    own().select({ kind: 'page', id: away.id }); await sheet.settle();
    expect(own().camera.k).toBeCloseTo(2.4);
    expect(shown(on(away.id), 60)).toBe(true);
    own().select(null); await scaleTo(0.1);
    own().select({ kind: 'page', id: 'f0-2' }); await sheet.settle();
    expect(own().camera.k).toBeGreaterThan(0.45);
    expect(shown(on('f0-2'), 60)).toBe(true);
  });

  it('uncovers the chosen page when its card takes a part of the width, and only then moves', async () => {
    const { on } = await open(atlas);
    const across = atlas.graph.nodes.map(({ id }) => id).sort((a, b) => on(a).x - on(b).x), right = must(across.at(-1)), left = must(across.find(id => on(id).x > 130));
    const before = { ...own().camera };
    own().select({ kind: 'page', id: left });
    sheet.resize(700, 640); await sheet.settle(20); sheet.resize(560, 640); await sheet.settle();
    expect(own().camera).toEqual(before);
    own().select({ kind: 'page', id: right }); await sheet.settle();
    expect(own().camera.k).toBeCloseTo(before.k);
    expect(on(right).x).toBeLessThan(500);
    expect(on(right).x).toBeGreaterThan(60);
  });

  it('stays where it is under a hand that is already down when the card opens', async () => {
    const onPick = vi.fn();
    const { on } = await open(atlas, { onPick });
    await scaleTo(0.7);
    const away = on('f0-0'), { k } = own().camera;
    // The chosen page is out of sight, so the sheet would go to it.
    sheet.wheel(300, 300, 0, { deltaX: away.x + 200 }); await sheet.settle();
    const still = own().camera, near = on('f1-2'), from = { x: near.x - 12, y: near.y - 12 }, to = { x: near.x + 12, y: near.y + 12 };
    own().select({ kind: 'page', id: 'f0-0' });
    sheet.pointer('down', from.x, from.y, { shiftKey: true });
    sheet.resize(700, 640); await sheet.settle();
    expect(own().camera).toEqual(still);
    sheet.pointer('move', to.x, to.y, { buttons: 1, shiftKey: true }); sheet.pointer('up', to.x, to.y, { shiftKey: true }); await sheet.settle();
    expect(onPick.mock.calls).toEqual([[['f1-2']]]);
    expect(own().camera).toEqual(still);
    // The same while the sheet itself is held.
    sheet.pointer('down', 20, 600);
    sheet.resize(600, 640); await sheet.settle();
    expect(own().camera).toEqual(still);
    sheet.pointer('move', 50, 590, { buttons: 1 }); await sheet.settle();
    expect(own().camera).toEqual({ k, x: still.x + 30, y: still.y - 10 });
    sheet.pointer('up', 50, 590); await sheet.settle();
  });

  it('takes pages with a frame, one by one with Shift, and a whole theme or folder at once', async () => {
    const onPick = vi.fn(), onSelect = vi.fn();
    let framing = false;
    const { on, at, ground } = await open(atlas, { onPick, onSelect, framing: () => framing });
    await scaleTo(0.7);
    const { x, y } = own().camera;
    const drag = async (from: Spot, to: Spot, more: MouseEventInit = {}) => {
      onPick.mockClear();
      sheet.pointer('down', from.x, from.y, more); sheet.pointer('move', to.x, to.y, { buttons: 1, ...more }); await sheet.settle(20); sheet.pointer('up', to.x, to.y, more);
      await sheet.settle();
      return onPick.mock.calls.map(([ids]: Array<unknown>) => Array.isArray(ids) ? ids.map(String).sort() : ids);
    };
    const a = on('f0-0'), b = on('f1-2'), corner = { x: Math.min(a.x, b.x) - 9, y: Math.min(a.y, b.y) - 9 }, other = { x: Math.max(a.x, b.x) + 9, y: Math.max(a.y, b.y) + 9 };
    const caught = atlas.graph.nodes.map(({ id }) => id).filter(id => { const spot = on(id); return spot.x >= corner.x && spot.x <= other.x && spot.y >= corner.y && spot.y <= other.y; }).sort();
    expect(caught.length).toBeGreaterThan(1);
    expect(await drag(corner, other, { shiftKey: true })).toEqual([caught]);
    framing = true;
    expect(await drag(other, corner)).toEqual([caught]);
    framing = false;
    expect(await drag(on('f1-4'), on('f1-4'), { shiftKey: true })).toEqual([['f1-4']]);
    const circle = must(ground.circles.get(must(atlas.home.get('f1-4')))), rim = at({ x: circle.x + circle.r - 3, y: circle.y });
    expect((await drag(rim, rim, { metaKey: true }))[0]).toHaveLength(11);
    const land = at(gap(ground, 'f0', at));
    expect((await drag(land, land, { shiftKey: true }))[0]).toHaveLength(14);
    expect(await drag({ x: 3, y: 636 }, { x: 3, y: 636 }, { shiftKey: true })).toEqual([]);
    expect(onSelect).not.toHaveBeenCalled();
    expect(own().camera).toMatchObject({ x, y });
    own().pick(new Set(['f1-4'])); await sheet.settle();
    expect(dotsAt(on('f1-4')).some(dot => dot.style === colours.accent)).toBe(true);
    expect(dotsAt(on('f1-5')).some(dot => dot.style === colours.accent)).toBe(false);
  });

  it('leads the arrow keys to the nearest thing of the same kind on that side', async () => {
    const { ground } = await open(atlas);
    const degree = new Map(atlas.graph.nodes.map(node => [node.id, node.degree]));
    const first = must(own().toward(null, 1, 0));
    expect(first).toEqual({ kind: 'page', id: 'f0-0' });
    expect(degree.get(first.id)).toBe(Math.max(...degree.values()));
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
      const from = must(ground.places.get('f0-0')), next = must(own().toward(first, dx, dy));
      const to = must(ground.places.get(next.id));
      expect(next.kind).toBe('page');
      expect((to.x - from.x) * dx + (to.y - from.y) * dy, dx + ' ' + dy).toBeGreaterThan(0);
      expect(near(from, to)).toBeLessThan(200);
    }
    const last = must([...ground.places].reduce((a, b) => a[1].x > b[1].x ? a : b))[0];
    expect(own().toward({ kind: 'page', id: last }, 1, 0)).toEqual({ kind: 'page', id: last });
    expect(must(own().toward({ kind: 'area', id: 'f0' }, 1, 0)).kind).toBe('area');
    expect(must(own().toward(group(atlas, 'f0-0'), 0, 1)).kind).toBe('group');
  });
});

describe('work behind the sheet', () => {
  const atlas = sample(12, { folders: 5, pages: 120, themes: 3 });
  it('arranges new pages in a worker, saves the places once and then needs no worker', async () => {
    const { worker, sent, load, restore } = inline();
    const onRest = vi.fn<(places: ReadonlyMap<string, Point>) => void>();
    try {
      await load;
      const make = vi.fn(() => worker);
      view = mapView(sheet.canvas, atlas, { ink, reduced: true, worker: make, onRest });
      for (let i = 0; i < 30 && !onRest.mock.calls.length; i += 1) { await sheet.settle(500); }
      await sheet.settle();
      expect(make).toHaveBeenCalledOnce();
      expect(onRest).toHaveBeenCalledOnce();
      const places = must(onRest.mock.calls[0]?.[0]);
      expect(problems(atlas, arrange(atlas, { aspect: 1.4, prior: places }))).toEqual([]);
      expect(sent.join(' ')).not.toMatch(/[A-Za-z]\d|Page/);
      expect(atlas.areas.every(area => title(area.name))).toBe(true);
      expect(sheet.pending).toBe(0);
      view.dispose();
      const second = vi.fn(silent);
      await open(atlas, { worker: second, onRest }, new Map(places));
      expect(second).not.toHaveBeenCalled();
      expect(onRest).toHaveBeenCalledOnce();
    } finally { restore(); }
  });

  it('rests completely while nothing changes', async () => {
    await open(atlas, { reduced: false });
    expect(sheet.pending).toBe(0);
    own().zoom(1.3); expect(sheet.pending).toBeGreaterThan(0);
    await sheet.settle();
    expect(sheet.pending).toBe(0);
    sheet.wheel(300, 300, 20, {}); await sheet.settle();
    expect(sheet.pending).toBe(0);
  });

  it('moves a ready picture instead of drawing thousands of pages again, and draws it anew at rest', async () => {
    const crowd = sample(4, { folders: 9, pages: 3200, themes: 5 });
    const { on } = await open(crowd);
    const circles = vi.spyOn(Path2D.prototype, 'arc');
    const frame = async (act: () => void) => { circles.mockClear(); act(); await sheet.settle(17); return circles.mock.calls.length; };
    for (let i = 0; i < 6; i += 1) { expect(await frame(() => { sheet.wheel(300, 300, 9, { deltaX: 7 }); })).toBeLessThan(400); }
    expect(await frame(() => { sheet.wheel(300, 300, -20); })).toBeLessThan(400);
    // The picture is in the right place while it moves, and exact once the sheet rests.
    expect(sheet.dots().some(dot => near(dot, on('p7')) < 1.5)).toBe(true);
    circles.mockClear(); await sheet.settle();
    expect(circles.mock.calls.length).toBeGreaterThan(3000);
    const id = must(crowd.graph.nodes.find(node => shown(on(node.id), 20) && node.kind === 'concept')).id;
    expect(dotsAt(on(id)).length).toBeGreaterThan(0);
  });

  it('draws at once with reduced motion', async () => {
    await open(atlas);
    const { k } = own().camera;
    own().zoom(1.5); await sheet.settle(40);
    expect(own().camera.k).toBeCloseTo(k * 1.5);
    own().fit(); await sheet.settle(40);
    expect(own().camera.k).toBeCloseTo(k);
  });

  it('takes new colours on repaint', async () => {
    let now = colours;
    await open(atlas, { ink: () => now });
    now = { ...colours, text: '#eee', paper: '#000' };
    own().repaint(); await sheet.settle();
    expect(sheet.texts().some(text => text.style === '#eee')).toBe(true);
    expect([...sheet.texts(), ...sheet.dots()].some(mark => mark.style === '#111')).toBe(false);
  });

  it('frees every canvas, the worker and the listeners on exit', async () => {
    const onSelect = vi.fn(), worker = silent(), make = vi.spyOn(document, 'createElement');
    const waiting = mapView(sheet.canvas, atlas, { ink, reduced: true, worker: () => worker, onSelect });
    await sheet.settle(100);
    waiting.dispose();
    expect(worker.terminate).toHaveBeenCalled();
    expect(sheet.canvas.width).toBe(0);
    expect(sheet.pending).toBe(0);
    await open(atlas, { onSelect });
    own().zoom(1.7); await sheet.settle();
    own().dispose();
    const pictures = make.mock.results.flatMap(({ value }) => value?.tagName === 'CANVAS' ? [Number(value.width)] : []);
    expect(pictures.length).toBeGreaterThan(0);
    expect(Math.max(...pictures)).toBe(0);
    sheet.click(300, 300);
    sheet.resize(500, 500);
    await sheet.settle();
    expect(onSelect).not.toHaveBeenCalled();
    expect(sheet.canvas.width).toBe(0);
  });

  it('stays usable when the worker fails', async () => {
    const broken = silent();
    view = mapView(sheet.canvas, folders([4, 3]), { ink, reduced: true, worker: () => broken });
    await sheet.settle(100);
    broken.onerror?.(new ErrorEvent('error'));
    await sheet.settle();
    expect(title('F0')).toBeDefined();
    expect(sheet.pending).toBe(0);
  });
});
