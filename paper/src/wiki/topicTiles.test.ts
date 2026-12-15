import { expect, it } from 'vitest';
import { topicTiles } from './topicTiles';

function topic(concepts: number) {
  return { concepts, id: String(concepts), name: 'Topic ' + concepts };
}

it('matches J5 proportions, with each additional topic accessible from Other', () => {
  const tiles = topicTiles([12, 22, 14, 9, 31, 48, 8, 6, 5].map(topic));
  expect(tiles.map(t => [t.count, t.width, t.height])).toEqual([
    [48,5,3], [31,3,3], [22,4,2], [14,4,1], [12,4,1], [9,3,1], [8,2,1], [11,3,1],
  ]);
  expect(tiles.at(-1)?.items.map(t => t.name)).toEqual(['Topic 6', 'Topic 5']);
});

it('keeps one or two topics selectable and creates no empty tiles', () => {
  expect(topicTiles([topic(0)])).toEqual([]);
  expect(topicTiles([topic(1)])[0]).toMatchObject({width:12,height:1,count:1});
  const tiles = topicTiles([topic(1), topic(100), topic(0)]);
  expect(tiles.map(t => t.width)).toEqual([10,2]);
  expect(tiles.flatMap(t => t.items)).toHaveLength(2);
});
