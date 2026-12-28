import { describe, expect, it } from 'vitest';
import type { LineKind, SheetGraph } from './data';
import { DEFAULT_LINES, sceneOf, visible } from './scene';
import type { By, Lines } from './scene';
import { graphOf, library, random } from './testScenes';

const every: Lines = { connection: true, text: true, auto: true };
const lines = (graph: SheetGraph) => graph.edges.map(edge => [[edge.source, edge.target].sort().join('–'), edge.line].join(' ')).sort();
const degrees = (graph: SheetGraph) => Object.fromEntries(graph.nodes.map(node => [node.id, node.degree]));

describe('what the sheet shows', () => {
  const graph = graphOf(
    [{ id: 'a', folder_ids: ['f'] }, { id: 'b', folder_ids: ['f'] }, { id: 'c', folder_ids: ['f'] }, { id: 'home', kind: 'folder', folder_ids: ['f'] }],
    [['a', 'b', 'auto'], ['b', 'a', 'connection'], ['a', 'b', 'text'], ['b', 'c', 'auto'], ['c', 'b', 'text'], ['a', 'c', 'auto'], ['a', 'home', 'text'], ['home', 'b', 'auto']],
  );

  it('hides automatic lists at first and never shows a folder overview as a page', () => {
    expect(DEFAULT_LINES).toEqual({ connection: true, text: true, auto: false });
    const seen = visible(graph, DEFAULT_LINES);
    expect(seen.nodes.map(node => node.id)).toEqual(['a', 'b', 'c']);
    expect(lines(seen)).toEqual(['a–b connection', 'b–c text']);
    expect(degrees(seen)).toEqual({ a: 1, b: 2, c: 1 });
  });

  it('draws one line for two pages, the strongest of those switched on', () => {
    expect(lines(visible(graph, every))).toEqual(['a–b connection', 'a–c auto', 'b–c text']);
    expect(lines(visible(graph, { ...every, connection: false }))).toEqual(['a–b text', 'a–c auto', 'b–c text']);
    expect(lines(visible(graph, { connection: false, text: false, auto: true }))).toEqual(['a–b auto', 'a–c auto', 'b–c auto']);
    const none = visible(graph, { connection: false, text: false, auto: false });
    expect(none.edges).toEqual([]);
    expect(degrees(none)).toEqual({ a: 0, b: 0, c: 0 });
  });

  it('leaves the loaded graph as it was', () => {
    const before = structuredClone(graph);
    visible(graph, DEFAULT_LINES);
    sceneOf(visible(graph, every), 'folder');
    expect(graph).toEqual(before);
  });

  it('agrees with a plain count on random libraries', () => {
    const rank: Record<LineKind, number> = { connection: 0, text: 1, auto: 2 };
    for (let seed = 1; seed <= 12; seed += 1) {
      const source = library(seed, { folders: 4, pages: 60, links: 4 });
      const next = random(seed);
      const show: Lines = { connection: next() < 0.7, text: next() < 0.7, auto: next() < 0.7 };
      const best = new Map<string, LineKind>();
      for (const { source: a, target: b, line } of source.edges) {
        const key = [a, b].sort().join('–'), previous = best.get(key);
        if (show[line] && (!previous || rank[line] < rank[previous])) { best.set(key, line); }
      }
      const seen = visible(source, show);
      expect(lines(seen)).toEqual([...best].map(pair => pair.join(' ')).sort());
      for (const node of seen.nodes) {
        expect(node.degree).toBe([...best.keys()].filter(key => key.split('–').includes(node.id)).length);
      }
    }
  });
});

describe('islands', () => {
  it('puts each folder on its own island, the largest first, pages without a folder last', () => {
    const scene = sceneOf(graphOf([
      { id: 'x1', folder_ids: ['small'] }, { id: 'n1' }, { id: 'n2' }, { id: 'n3' }, { id: 'y1', folder_ids: ['large'] }, { id: 'y2', folder_ids: ['large'] },
      { id: 'z1', folder_ids: ['another'] },
    ]), 'folder');
    expect(scene.by).toBe('folder');
    expect(scene.islands).toEqual([
      { id: 'large', name: 'Large', pages: ['y1', 'y2'] }, { id: 'another', name: 'Another', pages: ['z1'] },
      { id: 'small', name: 'Small', pages: ['x1'] }, { id: '', name: 'No folder', pages: ['n1', 'n2', 'n3'] },
    ]);
    expect(scene.between).toEqual([]);
  });

  it('stands a page of two folders between them, unless a folder would be left without pages', () => {
    const scene = sceneOf(graphOf([
      { id: 'both', folder_ids: ['b', 'a'] }, { id: 'a1', folder_ids: ['a'] }, { id: 'b1', folder_ids: ['b'] },
      { id: 'first', folder_ids: ['a', 'c'] }, { id: 'second', folder_ids: ['c', 'a'] }, { id: 'three', folder_ids: ['a', 'b', 'c'] },
    ]), 'folder');
    expect(Object.fromEntries(scene.islands.map(island => [island.id, island.pages]))).toEqual({ a: ['a1'], b: ['b1'], c: ['first'] });
    expect(scene.between).toEqual([
      { page: 'both', islands: ['b', 'a'] }, { page: 'second', islands: ['c', 'a'] }, { page: 'three', islands: ['a', 'b', 'c'] },
    ]);
  });

  it('inside a folder the islands are materials or the themes of those materials', () => {
    const graph = graphOf([
      { id: 'one', material_ids: ['lecture'] }, { id: 'two', material_ids: ['book'] }, { id: 'both', material_ids: ['lecture', 'book'] },
      { id: 'plain', material_ids: ['draft'] }, { id: 'mixed', material_ids: ['draft', 'book'] }, { id: 'mine' }, { id: 'other', material_ids: ['essay'] },
    ], [], { lecture: 'prices', book: 'prices', essay: 'risk' });
    const material = sceneOf(graph, 'material');
    expect(Object.fromEntries(material.islands.map(island => [island.name, island.pages]))).toEqual({
      Book: ['two'], Draft: ['plain'], Essay: ['other'], Lecture: ['one'], 'No material': ['mine'],
    });
    expect(material.between.map(item => item.page)).toEqual(['both', 'mixed']);
    const theme = sceneOf(graph, 'theme');
    expect(Object.fromEntries(theme.islands.map(island => [island.name, island.pages]))).toEqual({
      Prices: ['one', 'two', 'both', 'mixed'], Risk: ['other'], 'No theme': ['plain', 'mine'],
    });
    expect(theme.between).toEqual([]);
  });

  it('counts connections between islands once for each pair of pages and leaves other lines out', () => {
    const scene = sceneOf(visible(graphOf([
      { id: 'a1', folder_ids: ['a'] }, { id: 'a2', folder_ids: ['a'] }, { id: 'a3', folder_ids: ['a'] }, { id: 'b1', folder_ids: ['b'] },
      { id: 'b2', folder_ids: ['b'] }, { id: 'c1', folder_ids: ['c'] }, { id: 'ab', folder_ids: ['a', 'b'] }, { id: 'none' },
    ], [
      ['a1', 'b1', 'connection'], ['b1', 'a1', 'connection'], ['a2', 'b2', 'connection'], ['a1', 'a2', 'connection'], ['a3', 'b2', 'text'],
      ['a1', 'c1', 'auto'], ['ab', 'a1', 'connection'], ['ab', 'c1', 'connection'], ['none', 'c1', 'connection'],
    ]), every), 'folder');
    expect(scene.bundles).toEqual([
      { a: 'a', b: 'b', count: 2 }, { a: 'a', b: 'c', count: 1 }, { a: 'b', b: 'c', count: 1 }, { a: 'c', b: '', count: 1 },
    ]);
  });

  it('gives every page one place in random libraries, whatever the order of its folders', () => {
    for (let seed = 1; seed <= 25; seed += 1) {
      const graph = library(seed, { folders: 1 + seed % 9, pages: 20 + seed * 7, shared: 0.3, loose: 0.1 });
      const { islands, between: standing, bundles } = sceneOf(graph, 'folder');
      const placed = [...islands.flatMap(island => island.pages), ...standing.map(item => item.page)];
      expect([...placed].sort()).toEqual(graph.nodes.map(node => node.id).sort());
      expect(new Set(islands.map(island => island.id)).size).toBe(islands.length);
      const known = new Set(islands.map(island => island.id));
      for (const island of islands) { expect(island.pages.length).toBeGreaterThan(0); }
      for (const item of standing) {
        expect(item.islands).toEqual(graph.nodes.find(node => node.id === item.page)?.folder_ids);
        expect(item.islands.every(id => known.has(id))).toBe(true);
      }
      const order = islands.map(island => island.id);
      const sizes = islands.filter(island => island.id).map(island => island.pages.length);
      expect(sizes).toEqual([...sizes].sort((a, b) => b - a));
      expect(bundles.map(bundle => bundle.count)).toEqual(bundles.map(bundle => bundle.count).sort((a, b) => b - a));
      for (const { a, b } of bundles) { expect(order.indexOf(a)).toBeLessThan(order.indexOf(b)); }
    }
  });

  it('handles an empty sheet and a sheet with one page', () => {
    for (const by of ['folder', 'material', 'theme'] satisfies Array<By>) {
      expect(sceneOf(graphOf([]), by)).toMatchObject({ by, islands: [], between: [], bundles: [] });
      expect(sceneOf(graphOf([{ id: 'only' }]), by).islands).toHaveLength(1);
    }
  });
});
