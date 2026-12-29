import { describe, expect, it } from 'vitest';
import { atlasOf } from './atlas';
import type { Atlas, By } from './atlas';
import type { SheetGraph } from './data';
import { arrange, ISLAND_GAP, layoutInput, PAGE_GAP } from './islands';
import type { Point } from './islands';
import { DEFAULT_LINES, visible } from './scene';
import { between, graphOf, inside, library, mean, middle, must, problems, proportion, random, shifts } from './testScenes';
import type { Draft, Link, Size } from './testScenes';

const aspect = 1.4;
const map = (graph: SheetGraph, by: By = 'folder') => atlasOf(visible(graph, DEFAULT_LINES), by);
const sample = (seed: number, size: Size) => map(library(seed, size));
/** Folders of equal size: `f0-3` is page 3 of folder f0. Every `themes` pages next to each other share a material and its theme. */
const equal = (folders: number, pages: number, links: ReadonlyArray<Link> = [], extra: ReadonlyArray<Draft> = [], perTheme = pages) => {
  const theme = (i: number) => `m${Math.floor(i / pages)}-${Math.floor(i % pages / perTheme)}`;
  const all = Array.from({ length: folders * pages }, (_, i) => i);
  return graphOf([...all.map((i): Draft => ({ id: `f${Math.floor(i / pages)}-${i % pages}`, folder_ids: ['f' + Math.floor(i / pages)], material_ids: [theme(i)] })), ...extra],
    links, Object.fromEntries(all.map(i => [theme(i), 't' + theme(i)])));
};
const shared = (id: string): Draft => ({ id, folder_ids: ['f0', 'f1'] });
/** Four groups of pages for the test of linked pages. */
const quarter = (i: number) => i % 4;
const pagesOf = (atlas: Atlas, id: string) => must(atlas.areas.find(area => area.id === id)).groups.flatMap(group => group.pages);
const same = (places: ReadonlyMap<string, Point>) => Object.fromEntries([...places].sort(([a], [b]) => a.localeCompare(b)));

describe('places of the pages', () => {
  it('has room between pages and between folders', () => {
    expect(PAGE_GAP).toBe(44);
    expect(ISLAND_GAP).toBe(120);
  });

  it.each([
    { folders: 1, pages: 3 }, { folders: 2, pages: 9, themes: 2 }, { folders: 3, pages: 60, themes: 9 }, { folders: 7, pages: 260, themes: 6 },
    { folders: 24, pages: 500, themes: 4 }, { folders: 60, pages: 180 }, { folders: 5, pages: 220, shared: 0.35, themes: 5 },
    { folders: 6, pages: 90, loose: 0.5, themes: 3 }, { folders: 4, pages: 160, links: 12, themes: 40 },
  ] satisfies Array<Size>)('keeps every distance with $pages pages, $folders folders, $themes themes', size => {
    for (const seed of [3, 41]) {
      const graph = library(seed, size);
      for (const by of ['folder', 'theme', 'material'] satisfies Array<By>) {
        const atlas = map(graph, by);
        expect(problems(atlas, arrange(atlas, { aspect })), by).toEqual([]);
      }
    }
  });

  it('is the same each time and does not change the map', () => {
    const atlas = sample(8, { folders: 6, pages: 150, themes: 4 });
    const before = structuredClone(atlas);
    const first = arrange(atlas, { aspect });
    expect(atlas).toEqual(before);
    expect(arrange(structuredClone(atlas), { aspect })).toEqual(first);
  });

  it('works for an empty sheet, one page and one folder', () => {
    expect(arrange(map(graphOf([])), { aspect })).toEqual({ places: new Map(), circles: new Map(), outlines: new Map() });
    for (const pages of [1, 2]) {
      const atlas = map(equal(1, pages));
      expect(problems(atlas, arrange(atlas, { aspect }))).toEqual([]);
    }
  });

  it('sends the worker numbers only', () => {
    const atlas = sample(8, { folders: 6, pages: 60, themes: 4 });
    const words = (value: unknown): Array<string> => typeof value === 'string' ? [value] : value && typeof value === 'object' ? Object.values(value).flatMap(words) : [];
    const { prior, ...rest } = layoutInput(atlas, { aspect, prior: arrange(atlas, { aspect }).places });
    expect(words({ ...rest, prior: [...prior] })).toEqual([]);
  });

  it('stands a shared page between its two folders', () => {
    for (const folders of [2, 3]) {
      const atlas = map(equal(folders, 14, [], ['s1', 's2', 's3'].map(shared), 5));
      const result = arrange(atlas, { aspect });
      expect(problems(atlas, result)).toEqual([]);
      const [a, b] = [middle(pagesOf(atlas, 'f0'), result.places), middle(pagesOf(atlas, 'f1'), result.places)];
      for (const { page } of atlas.between) {
        const point = must(result.places.get(page));
        const along = ((point.x - a.x) * (b.x - a.x) + (point.y - a.y) * (b.y - a.y)) / between(a, b) ** 2;
        expect(along).toBeGreaterThan(0.15);
        expect(along).toBeLessThan(0.85);
        expect(between(point, a) + between(point, b)).toBeLessThan(between(a, b) * 1.35);
      }
    }
  });

  it('gathers many shared pages instead of drawing them out into a thread', () => {
    const atlas = map(equal(2, 20, [], Array.from({ length: 80 }, (_, i) => shared('s' + i))));
    const result = arrange(atlas, { aspect });
    expect(problems(atlas, result)).toEqual([]);
    expect(proportion(result.places)).toBeGreaterThan(aspect / 3);
    expect(proportion(result.places)).toBeLessThan(aspect * 3);
  });

  it.each([['folders', 'folder'], ['themes of one folder', 'theme']] as const)('moves %s with many links closer to each other', (_, by) => {
    const pairs = [[0, 5], [1, 6], [2, 7], [3, 4]] as const;
    const page = (group: number, i: number) => by === 'folder' ? `f${group}-${i}` : `f0-${group * 12 + i}`;
    const links = pairs.flatMap(([a, b]) => Array.from({ length: 10 }, (_unused, i): Link => [page(a, i), page(b, i), 'connection']));
    const { places } = arrange(map(by === 'folder' ? equal(8, 12, links) : equal(1, 96, links, [], 12), by), { aspect });
    const centre = Array.from({ length: 8 }, (_unused, group) => middle(Array.from({ length: 12 }, (_page, i) => page(group, i)), places));
    const joined = pairs.map(([a, b]) => between(must(centre[a]), must(centre[b])));
    const others = centre.flatMap((a, i) => centre.slice(i + 1).flatMap((b, j) => pairs.some(([x, y]) => (x === i && y === i + 1 + j) || (y === i && x === i + 1 + j)) ? [] : [between(a, b)]));
    expect(mean(joined)).toBeLessThan(mean(others) * 0.85);
    expect(Math.max(...joined)).toBeLessThan(mean(others));
  });

  it('moves linked pages of a theme closer to each other', () => {
    const next = random(5);
    const links: Array<Link> = [];
    for (let i = 0; i < 48; i += 1) {
      for (let j = i + 1; j < 48; j += 1) { if (quarter(i) === quarter(j) && next() < 0.4) { links.push([`f0-${i}`, `f0-${j}`, 'text']); } }
    }
    const { places } = arrange(map(equal(1, 48, links)), { aspect });
    const near: Array<number> = [], far: Array<number> = [];
    for (let i = 0; i < 48; i += 1) {
      for (let j = i + 1; j < 48; j += 1) { (quarter(i) === quarter(j) ? near : far).push(between(must(places.get(`f0-${i}`)), must(places.get(`f0-${j}`)))); }
    }
    expect(mean(near)).toBeLessThan(mean(far) * 0.8);
  });

  it('takes the shape of the sheet', () => {
    const shapes = [map(equal(9, 16)), map(equal(14, 10)), map(equal(1, 200, [], [], 10), 'theme')];
    for (const atlas of shapes) {
      expect(proportion(arrange(atlas, { aspect: 2 }).places)).toBeGreaterThan(1.2);
      expect(proportion(arrange(atlas, { aspect: 0.5 }).places)).toBeLessThan(0.85);
    }
  });

  it('does not stretch: the pages of a theme stay a compact group', () => {
    for (const { r } of arrange(map(equal(3, 100)), { aspect }).circles.values()) {
      // 100 pages, each with room for itself: neither a heap nor a desert.
      expect(Math.PI * r ** 2).toBeGreaterThan(100 * PAGE_GAP ** 2 * 0.8);
      expect(Math.PI * r ** 2).toBeLessThan(100 * PAGE_GAP ** 2 * 4);
    }
  });
});

describe('places from the last time', () => {
  const size = { folders: 6, pages: 400, shared: 0.06, themes: 5 };
  const graph = library(17, size), atlas = map(graph);
  const first = arrange(atlas, { aspect });
  const without = (gone: (id: string) => boolean): SheetGraph => ({ ...graph, nodes: graph.nodes.filter(node => !gone(node.id)), edges: graph.edges.filter(edge => !gone(edge.source) && !gone(edge.target)) });
  const add = (pages: ReadonlyArray<Draft>, links: ReadonlyArray<Link> = []) => map({
    ...graph, ...(({ nodes, edges }) => ({ nodes, edges }))(graphOf([...graph.nodes, ...pages], [...graph.edges.map((edge): Link => [edge.source, edge.target, edge.line]), ...links])),
  });

  it('stay exactly as they were: in another window, without deleted pages and with concepts alone', () => {
    expect(same(arrange(atlas, { aspect: 0.7, prior: first.places }).places)).toEqual(same(first.places));
    const deleted = new Set([atlas.areas[0]?.groups[0]?.pages[2], atlas.areas[1]?.groups[0]?.pages[0]]);
    const notes = new Set(graph.nodes.filter(node => node.kind === 'note').map(node => node.id));
    for (const gone of [deleted, notes]) {
      const fewer = map(without(id => gone.has(id))), next = arrange(fewer, { aspect, prior: first.places });
      expect(problems(fewer, next)).toEqual([]);
      expect(same(next.places)).toEqual(same(new Map([...first.places].filter(([id]) => !gone.has(id)))));
    }
  });

  it('new pages push their neighbours aside and rebuild nothing', () => {
    const home = must(atlas.areas[1]?.groups[0]), sibling = must(graph.nodes.find(node => node.id === home.pages[0]));
    const drafts = Array.from({ length: 8 }, (_, i): Draft => ({ id: 'new' + i, folder_ids: sibling.folder_ids, material_ids: sibling.material_ids }));
    const more = add(drafts, [['new1', sibling.id, 'text']]);
    const next = arrange(more, { aspect, prior: first.places });
    expect(problems(more, next)).toEqual([]);
    for (const group of atlas.areas.flatMap(area => area.groups)) {
      expect(Math.max(...shifts(group.pages, first.places, next.places, true)), group.id).toBeLessThan(0.5);
      expect(Math.max(...shifts(group.pages, first.places, next.places)), group.id).toBeLessThan(160);
    }
    const still = graph.nodes.filter(node => shifts([node.id], first.places, next.places).every(distance => distance < 1));
    expect(still.length).toBeGreaterThan(graph.nodes.length / 3);
  });

  it('a new folder stands beside the others', () => {
    const more = add(Array.from({ length: 12 }, (_, i): Draft => ({ id: 'new' + i, folder_ids: ['fresh'] })));
    const next = arrange(more, { aspect, prior: first.places });
    expect(problems(more, next)).toEqual([]);
    const settled = atlas.areas.flatMap(area => area.groups.flatMap(group => group.pages));
    expect(Math.max(...shifts(settled, first.places, next.places))).toBeLessThan(0.5);
  });

  it('a page that changed its folder moves there and the rest stays', () => {
    const [from, to] = [must(atlas.areas[0]), must(atlas.areas[1])], id = must(from.groups[0]?.pages[0]);
    const sibling = must(graph.nodes.find(node => node.id === to.groups[0]?.pages[0]));
    const moved = map({ ...graph, nodes: graph.nodes.map(node => node.id === id ? { ...node, folder_ids: [to.id], material_ids: sibling.material_ids } : node) });
    const next = arrange(moved, { aspect, prior: first.places });
    expect(problems(moved, next)).toEqual([]);
    expect(inside(must(next.outlines.get(to.id)), must(next.places.get(id)))).toBe(true);
    const settled = atlas.areas.flatMap(area => area.groups.flatMap(group => group.pages)).filter(page => page !== id);
    expect(Math.max(...shifts(settled, first.places, next.places))).toBeLessThan(80);
  });

  it('are repaired when they are damaged', () => {
    const next = random(2);
    const heap = new Map(graph.nodes.map(node => [node.id, { x: next() * 700, y: next() * 500 }]));
    const spot = new Map(graph.nodes.map(node => [node.id, { x: 5, y: 5 }]));
    const damaged = new Map(first.places).set('p1', { x: Number.NaN, y: 0 }).set('p2', { x: 1e300, y: 0 });
    for (const prior of [heap, spot, damaged, new Map()]) {
      expect(problems(atlas, arrange(atlas, { aspect, prior }))).toEqual([]);
    }
  });
});

it.each([
  ['10,000 pages in 40 folders', 'folder', { folders: 40, pages: 10_000, themes: 8 }], ['10,000 pages in one folder', 'theme', { folders: 1, pages: 10_000, loose: 0, themes: 60 }],
  ['10,000 pages without a theme', 'folder', { folders: 1, pages: 10_000, loose: 0 }],
] as const)('arranges %s in ten seconds', (_, by, size) => {
  const atlas = map(library(23, size), by);
  const start = performance.now();
  const result = arrange(atlas, { aspect });
  const spent = performance.now() - start;
  expect(problems(atlas, result)).toEqual([]);
  expect(spent).toBeLessThan(10_000);
}, 60_000);
