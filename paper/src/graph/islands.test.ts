import { describe, expect, it } from 'vitest';
import { arrange, ISLAND_GAP, PAGE_GAP } from './islands';
import type { Point } from './islands';
import { DEFAULT_LINES, sceneOf, visible } from './scene';
import type { Scene } from './scene';
import { between, graphOf, inside, library, mean, middle, must, problems, proportion, random, shifts } from './testScenes';
import type { Draft, Link } from './testScenes';

const aspect = 1.4;
const folderScene = (seed: number, size: Parameters<typeof library>[1]) => sceneOf(visible(library(seed, size), DEFAULT_LINES), 'folder');
/** Folders of equal size: `f0-3` is page 3 of folder f0. */
const equal = (folders: number, pages: number, links: ReadonlyArray<Link> = [], extra: ReadonlyArray<Draft> = []): Scene => sceneOf(graphOf([
  ...Array.from({ length: folders * pages }, (_, i): Draft => ({ id: `f${Math.floor(i / pages)}-${i % pages}`, folder_ids: ['f' + Math.floor(i / pages)] })), ...extra,
], links), 'folder');
const shared = (id: string): Draft => ({ id, folder_ids: ['f0', 'f1'] });
/** Four groups of pages for the test of linked pages. */
const group = (i: number) => i % 4;
const centreOf = (scene: Scene, id: string, places: ReadonlyMap<string, Point>) => middle(must(scene.islands.find(island => island.id === id)).pages, places);
const same = (places: ReadonlyMap<string, Point>) => Object.fromEntries([...places].sort(([a], [b]) => a.localeCompare(b)));

describe('places of the pages', () => {
  it('has room between pages and between islands', () => {
    expect(PAGE_GAP).toBe(44);
    expect(ISLAND_GAP).toBe(120);
  });

  it.each([
    { folders: 1, pages: 3 }, { folders: 2, pages: 9 }, { folders: 3, pages: 60 }, { folders: 7, pages: 260 }, { folders: 24, pages: 500 },
    { folders: 60, pages: 180 }, { folders: 5, pages: 220, shared: 0.35 }, { folders: 6, pages: 90, loose: 0.5 }, { folders: 4, pages: 160, links: 12 },
  ])('keeps every distance in a library of $pages pages and $folders folders', size => {
    for (const seed of [3, 41]) {
      const scene = folderScene(seed, size);
      expect(problems(scene, arrange(scene, { aspect }))).toEqual([]);
    }
  });

  it('is the same each time and does not change the scene', () => {
    const scene = folderScene(8, { folders: 6, pages: 150 });
    const before = structuredClone(scene);
    const first = arrange(scene, { aspect });
    expect(scene).toEqual(before);
    expect(arrange(structuredClone(scene), { aspect })).toEqual(first);
  });

  it('works for an empty sheet, one page and one island', () => {
    expect(arrange(sceneOf(graphOf([]), 'folder'), { aspect })).toEqual({ places: new Map(), outlines: new Map() });
    for (const pages of [1, 2]) {
      const scene = equal(1, pages);
      expect(problems(scene, arrange(scene, { aspect }))).toEqual([]);
    }
  });

  it('stands a shared page between its two islands', () => {
    for (const folders of [2, 3]) {
      const scene = equal(folders, 14, [], ['s1', 's2', 's3'].map(shared));
      const result = arrange(scene, { aspect });
      expect(problems(scene, result)).toEqual([]);
      const [a, b] = [centreOf(scene, 'f0', result.places), centreOf(scene, 'f1', result.places)];
      for (const { page } of scene.between) {
        const point = must(result.places.get(page));
        const along = ((point.x - a.x) * (b.x - a.x) + (point.y - a.y) * (b.y - a.y)) / between(a, b) ** 2;
        expect(along).toBeGreaterThan(0.15);
        expect(along).toBeLessThan(0.85);
        expect(between(point, a) + between(point, b)).toBeLessThan(between(a, b) * 1.35);
      }
    }
  });

  it('gathers many shared pages instead of drawing them out into a thread', () => {
    const scene = equal(2, 20, [], Array.from({ length: 80 }, (_, i) => ({ id: 's' + i, folder_ids: ['f0', 'f1'] })));
    const result = arrange(scene, { aspect });
    expect(problems(scene, result)).toEqual([]);
    expect(proportion(result.places)).toBeGreaterThan(aspect / 3);
    expect(proportion(result.places)).toBeLessThan(aspect * 3);
  });

  it('moves islands with many connections closer to each other', () => {
    const pairs = [[0, 5], [1, 6], [2, 7], [3, 4]] as const;
    const links = pairs.flatMap(([a, b]) => Array.from({ length: 10 }, (_, i): Link => [`f${a}-${i}`, `f${b}-${i}`, 'connection']));
    const scene = equal(8, 12, links);
    const { places } = arrange(scene, { aspect });
    const centre = Array.from({ length: 8 }, (_, i) => centreOf(scene, 'f' + i, places));
    const joined = pairs.map(([a, b]) => between(must(centre[a]), must(centre[b])));
    const others = centre.flatMap((a, i) => centre.slice(i + 1).flatMap((b, j) => pairs.some(([x, y]) => (x === i && y === i + 1 + j) || (y === i && x === i + 1 + j)) ? [] : [between(a, b)]));
    expect(mean(joined)).toBeLessThan(mean(others) * 0.85);
    expect(Math.max(...joined)).toBeLessThan(mean(others));
  });

  it('moves linked pages of an island closer to each other', () => {
    const next = random(5);
    const links: Array<Link> = [];
    for (let i = 0; i < 48; i += 1) {
      for (let j = i + 1; j < 48; j += 1) { if (group(i) === group(j) && next() < 0.4) { links.push([`f0-${i}`, `f0-${j}`, 'text']); } }
    }
    const { places } = arrange(equal(1, 48, links), { aspect });
    const near: Array<number> = [], far: Array<number> = [];
    for (let i = 0; i < 48; i += 1) {
      for (let j = i + 1; j < 48; j += 1) { (group(i) === group(j) ? near : far).push(between(must(places.get(`f0-${i}`)), must(places.get(`f0-${j}`)))); }
    }
    expect(mean(near)).toBeLessThan(mean(far) * 0.8);
  });

  it('takes the shape of the sheet', () => {
    for (const [folders, pages] of [[2, 25], [9, 16], [14, 10]] as const) {
      const wide = proportion(arrange(equal(folders, pages), { aspect: 2 }).places);
      const tall = proportion(arrange(equal(folders, pages), { aspect: 0.5 }).places);
      expect(wide).toBeGreaterThan(1.2);
      expect(tall).toBeLessThan(0.85);
    }
  });

  it('does not stretch: the pages of an island stay a compact group', () => {
    const scene = equal(3, 100);
    const { outlines } = arrange(scene, { aspect });
    for (const outline of outlines.values()) {
      const area = Math.abs(outline.reduce((sum, a, i) => { const b = must(outline[(i + 1) % outline.length]); return sum + a.x * b.y - b.x * a.y; }, 0)) / 2;
      // 100 pages, each with room for itself: neither a heap nor a desert.
      expect(area).toBeGreaterThan(100 * PAGE_GAP ** 2 * 0.8);
      expect(area).toBeLessThan(100 * PAGE_GAP ** 2 * 6);
    }
  });
});

describe('places from the last time', () => {
  const size = { folders: 6, pages: 170, shared: 0.06 };
  const graph = library(17, size);
  const scene = sceneOf(visible(graph, DEFAULT_LINES), 'folder');
  const first = arrange(scene, { aspect });

  it('stay exactly as they were, also in another window and after a page is deleted', () => {
    expect(same(arrange(scene, { aspect: 0.7, prior: first.places }).places)).toEqual(same(first.places));
    const gone = must(scene.islands[0]?.pages[2]);
    const fewer = sceneOf(visible({ ...graph, nodes: graph.nodes.filter(node => node.id !== gone), edges: graph.edges.filter(edge => edge.source !== gone && edge.target !== gone) }, DEFAULT_LINES), 'folder');
    const next = arrange(fewer, { aspect, prior: first.places });
    expect(problems(fewer, next)).toEqual([]);
    expect(same(next.places)).toEqual(same(new Map([...first.places].filter(([id]) => id !== gone))));
  });

  it('a new page moves only its own island, and only a little', () => {
    const home = must(scene.islands[1]);
    const more = sceneOf(visible(graphOf(
      [...graph.nodes, { id: 'new1', folder_ids: [home.id] }, { id: 'new2', folder_ids: [home.id] }],
      [...graph.edges.map((edge): Link => [edge.source, edge.target, edge.line]), ['new1', must(home.pages[0]), 'text']],
    ), DEFAULT_LINES), 'folder');
    const next = arrange(more, { aspect, prior: first.places });
    expect(problems(more, next)).toEqual([]);
    for (const island of more.islands) {
      const moved = Math.max(...shifts(island, first.places, next.places));
      expect(moved).toBeLessThanOrEqual(island.id === home.id ? 60 : 0.5);
    }
  });

  it('are not used when they break the rules, as in the old heap', () => {
    const next = random(2);
    const heap = new Map(scene.graph.nodes.map(node => [node.id, { x: next() * 700, y: next() * 500 }]));
    const damaged = new Map(first.places).set('p1', { x: Number.NaN, y: 0 });
    expect(arrange(scene, { aspect, prior: heap })).toEqual(first);
    expect(problems(scene, arrange(scene, { aspect, prior: damaged }))).toEqual([]);
    expect(problems(scene, arrange(scene, { aspect, prior: new Map() }))).toEqual([]);
  });

  it('still fit when a page has changed its folder', () => {
    const [from, to] = [must(scene.islands[0]), must(scene.islands[1])];
    const moved = sceneOf(visible({ ...graph, nodes: graph.nodes.map(node => node.id === from.pages[0] ? { ...node, folder_ids: [to.id] } : node) }, DEFAULT_LINES), 'folder');
    const next = arrange(moved, { aspect, prior: first.places });
    expect(problems(moved, next)).toEqual([]);
    expect(inside(must(next.outlines.get(to.id)), must(next.places.get(must(from.pages[0]))))).toBe(true);
  });
});

it.each([
  ['5,000 pages in 40 folders', { folders: 40, pages: 5000 }], ['3,000 pages in one folder', { folders: 1, pages: 3000, loose: 0 }],
])('arranges %s in ten seconds', (_, size) => {
  const scene = folderScene(23, size);
  const start = performance.now();
  const result = arrange(scene, { aspect });
  const spent = performance.now() - start;
  expect(problems(scene, result)).toEqual([]);
  expect(spent).toBeLessThan(10_000);
}, 60_000);
