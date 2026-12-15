import type { KbArea } from '../types';

type Tile<T> = { items: Array<T>; count: number; width: number; height: number };

// Divide a J5 row by concept count. Keep two columns for the narrowest label
// and give rounding remainders to the tiles furthest from their ideal width.
function spans(counts: Array<number>) {
  if (!counts.length) {return [];}
  const total = counts.reduce((sum, n) => sum + n, 0);
  const widths = counts.map(() => 2);
  for (let cells = counts.length * 2; cells < 12; ++cells) {
    let largest = -Infinity;
    let next = 0;
    counts.forEach((count, i) => {
      const gap = count * 12 / total - (widths[i] ?? 0);
      if (gap > largest) {largest = gap; next = i;}
    });
    widths[next] = (widths[next] ?? 0) + 1;
  }
  return widths;
}

export function topicTiles<T extends Pick<KbArea,'concepts'>>(areas: Array<T>): Array<Tile<T>> {
  const sorted = areas.filter(a => a.concepts).sort((a,b) => (b.concepts ?? 0) - (a.concepts ?? 0));
  const items = sorted.slice(0, sorted.length > 8 ? 7 : 8).map(item => [item]);
  if (sorted.length > 8) {items.push(sorted.slice(7));}
  const tiles = items.map(group => ({
    items: group, count: group.reduce((sum, a) => sum + (a.concepts ?? 0), 0), width: 0, height: 1,
  }));
  const [first, second, third, fourth] = tiles;
  if (tiles.length > 4 && first && second && third && fourth) {
    // In J5 the third and fourth topics share the last column of the upper row.
    const [a, b, c] = spans([first.count, second.count, third.count + fourth.count]);
    first.width = a ?? 0;
    second.width = b ?? 0;
    third.width = fourth.width = c ?? 0;
    first.height = second.height = 3;
    third.height = 2;
  }
  const row = tiles.length > 4 ? tiles.slice(4) : tiles;
  const widths = spans(row.map(tile => tile.count));
  row.forEach((tile, i) => {tile.width = widths[i] ?? 0;});
  return tiles;
}
