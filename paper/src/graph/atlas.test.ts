import { describe, expect, it } from 'vitest';
import { atlasOf, pagesOf } from './atlas';
import type { By } from './atlas';
import { DEFAULT_LINES, visible } from './scene';
import { graphOf, library } from './testScenes';

const shape = (atlas: ReturnType<typeof atlasOf>) => atlas.areas.map(area => [area.name, area.groups.map(group => [group.name, group.pages])]);

describe('what stands on the map', () => {
  const topics = { lecture: 'prices', book: 'prices', essay: 'risk' };
  const graph = graphOf([
    { id: 'one', folder_ids: ['city'], material_ids: ['lecture'] }, { id: 'two', folder_ids: ['city'], material_ids: ['essay', 'lecture', 'book'] },
    { id: 'tie', folder_ids: ['city'], material_ids: ['essay', 'book'] }, { id: 'mine', folder_ids: ['city'] },
    { id: 'far', folder_ids: ['law'], material_ids: ['lecture'] }, { id: 'both', folder_ids: ['city', 'law'], material_ids: ['book'] },
  ], [['one', 'two', 'text'], ['one', 'tie', 'connection'], ['two', 'tie', 'text'], ['tie', 'far', 'connection'], ['both', 'one', 'connection']], topics);

  it('puts themes inside folders, the largest first', () => {
    const atlas = atlasOf(graph, 'folder');
    expect(atlas.whole).toBe(true);
    expect(shape(atlas)).toEqual([['City', [['Prices', ['one', 'two']], ['Risk', ['tie']], ['No theme', ['mine']]]], ['Law', [['Prices', ['far']]]]]);
    expect(atlas.between).toEqual([{ page: 'both', islands: ['city', 'law'] }]);
    expect(atlas.ties).toEqual([{ a: 'city', b: 'law', count: 1 }]);
  });

  it('gives a page to the theme of most of its materials, and to its first material', () => {
    expect(shape(atlasOf(graph, 'theme'))).toEqual([['', [['Prices', ['one', 'two', 'far', 'both']], ['Risk', ['tie']], ['No theme', ['mine']]]]]);
    expect(shape(atlasOf(graph, 'material'))).toEqual([['', [['Essay', ['two', 'tie']], ['Lecture', ['one', 'far']], ['Book', ['both']], ['No material', ['mine']]]]]);
    expect(atlasOf(graph, 'theme').between).toEqual([]);
  });

  it('groups by material when the library has no themes', () => {
    const plain = { ...graph, topics: [], materials: graph.materials.map(item => ({ ...item, topic: null })) };
    const atlas = atlasOf(plain, 'folder');
    expect(atlas.kind).toBe('material');
    expect(shape(atlas)).toEqual([['City', [['Essay', ['two', 'tie']], ['Lecture', ['one']], ['No material', ['mine']]]], ['Law', [['Lecture', ['far']]]]]);
    expect(atlasOf(graph, 'folder').kind).toBe('theme');
    expect(atlasOf(graph, 'material').kind).toBe('material');
  });

  it('counts the lines from one theme to each other theme', () => {
    const atlas = atlasOf(graph, 'folder');
    const id = (area: string, name: string) => atlas.areas.find(item => item.id === area)?.groups.find(item => item.name === name)?.id ?? '';
    const prices = id('city', 'Prices'), risk = id('city', 'Risk'), law = id('law', 'Prices');
    expect(new Set([prices, risk, law]).size).toBe(3);
    expect(atlas.near.get(prices)).toEqual(new Map([[risk, 2]]));
    expect(atlas.near.get(risk)).toEqual(new Map([[prices, 2], [law, 1]]));
    expect(atlas.near.get(law)).toEqual(new Map([[risk, 1]]));
  });

  it('counts a page of two folders in each of them', () => {
    const atlas = atlasOf(graph, 'folder');
    expect(atlas.areas.map(area => area.pages.length)).toEqual([5, 2]);
    expect([...pagesOf(atlas, { kind: 'area', id: 'law' })].sort()).toEqual(['both', 'far']);
    expect(pagesOf(atlas, { kind: 'group', id: atlas.home.get('one') ?? '' })).toEqual(['one', 'two']);
    expect(pagesOf(atlas, { kind: 'page', id: 'tie' })).toEqual(['tie']);
    expect(pagesOf(atlas, { kind: 'group', id: 'gone' })).toEqual([]);
  });

  it('gives every page one place in random libraries and does not change them', () => {
    for (let seed = 1; seed <= 12; seed += 1) {
      const own = visible(library(seed, { folders: 1 + seed % 6, pages: 40 + seed * 9, shared: 0.2, loose: 0.1, themes: seed % 5 }), DEFAULT_LINES);
      const before = structuredClone(own);
      for (const by of ['folder', 'theme', 'material'] satisfies Array<By>) {
        const atlas = atlasOf(own, by);
        const placed = [...atlas.areas.flatMap(area => area.groups.flatMap(group => group.pages)), ...atlas.between.map(item => item.page)];
        expect([...placed].sort()).toEqual(own.nodes.map(node => node.id).sort());
        for (const area of atlas.areas) {
          const sizes = area.groups.map(group => group.pages.length);
          expect(sizes).toEqual([...sizes].sort((a, b) => b - a));
          expect(Math.min(...sizes)).toBeGreaterThan(0);
        }
      }
      expect(own).toEqual(before);
    }
  });

  it('is empty for an empty library', () => {
    for (const by of ['folder', 'theme', 'material'] satisfies Array<By>) { expect(atlasOf(graphOf([]), by).areas).toEqual([]); }
  });
});
