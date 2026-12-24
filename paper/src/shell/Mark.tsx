import { useRef } from 'react';
import { useLook } from '../core';

const letters = [
  ['.###.', '#...#', '#....', '.###.', '....#', '#...#', '.###.'],
  ['#...#', '#..#.', '#.#..', '##...', '#.#..', '#..#.', '#...#'],
  ['.###.', '#...#', '#...#', '#####', '#...#', '#...#', '#...#'],
  ['#####', '....#', '...#.', '..#..', '.#...', '#....', '#####'],
];
const wings = ['##...##', '###.###', '.#####.', '...#...', '.##.##.', '##...##'];
const step = 4;
const size = 3.3;

/** The same number for the same cell on every start, so the texture of the name never changes. */
function grain(n: number) {
  const x = Math.sin(n * 127.1 + 11.7) * 43_758.5453;
  return x - Math.floor(x);
}
type Cell = { x: number; y: number; tone: number; drift: string };
export function cells(bitmap: ReadonlyArray<string>, left: number, seed: number) {
  const found: Array<Cell> = [];
  bitmap.forEach((line, y) => Array.from(line).forEach((mark, x) => {
    if (mark !== '#') {return;}
    const n = seed + found.length + 1;
    const turn = grain(n + 7) * Math.PI * 2;
    const reach = 18 + grain(n + 3) * 34;
    found.push({ x: left + x, y, tone: 0.72 + grain(n) * 0.28,
      drift: `${(Math.cos(turn) * reach).toFixed(1)}px ${(Math.sin(turn) * reach - 10).toFixed(1)}px` });
  }));
  return found;
}
const name = letters.flatMap((letter, i) => cells(letter, i * 6, i * 40));
const fly = cells(wings, 0, 200);
const width = 23 * step - (step - size);
const height = 7 * step - (step - size);

export function Butterfly() {
  return <svg viewBox="0 0 7 6" className="sb-fly" aria-hidden="true">
    {fly.map(cell => <rect key={cell.x + ':' + cell.y} x={cell.x} y={cell.y} width=".86" height=".86" rx=".15" opacity={cell.tone.toFixed(2)}/>)}
  </svg>;
}

/** The name in the animals' cells. A click scatters it, like an animal on the start page. */
export function Wordmark() {
  const { motion } = useLook();
  const mark = useRef<SVGSVGElement>(null);
  function scatter() {
    if (motion !== 'full') {return;}
    mark.current?.querySelectorAll('rect').forEach((rect, i) => {
      const drift = name[i]?.drift;
      if (!drift || rect.getAnimations().length) {return;}
      rect.animate([
        { translate: '0px 0px', opacity: rect.getAttribute('opacity') ?? 1 },
        { translate: drift, opacity: 0, offset: 0.45 },
        { translate: '0px 0px', opacity: rect.getAttribute('opacity') ?? 1 },
      ], { duration: 1150, easing: 'cubic-bezier(.16, 1, .3, 1)' });
    });
  }
  return <button type="button" className="sb-name" tabIndex={-1} aria-label="SKAZ" onClick={scatter}>
    <svg ref={mark} viewBox={`0 0 ${width} ${height}`} aria-hidden="true">
      {name.map(cell => <rect key={cell.x + ':' + cell.y} x={cell.x * step} y={cell.y * step} width={size} height={size} rx=".7" opacity={cell.tone.toFixed(2)}/>)}
    </svg>
  </button>;
}
