import { useRef } from 'react';
import { useLook } from '../core';
import { Face, useMainFace } from '../shared/face/Face';
import { chooseFace } from '../shared/face/looks';
import type { Mood } from '../shared/face/looks';
import { cells } from '../shell/Mark';
import './title.css';

const letters = [
  ['#####', '#....', '#....', '####.', '#....', '#....', '#####'],
  ['#...#', '#...#', '.#.#.', '..#..', '.#.#.', '#...#', '#...#'],
  ['####.', '#...#', '#...#', '####.', '#....', '#....', '#....'],
  ['#....', '#....', '#....', '#....', '#....', '#....', '#####'],
  ['.###.', '#...#', '#...#', '#...#', '#...#', '#...#', '.###.'],
  ['####.', '#...#', '#...#', '####.', '#.#..', '#..#.', '#...#'],
  ['#####', '#....', '#....', '####.', '#....', '#....', '#####'],
];
const word = letters.flatMap((letter, i) => cells(letter, i * 6, 60 + i * 40));
const width = (letters.length * 6 - 1) * 4 - 0.7;

/** The section's name in SKAZ's cells, with the agent's character where the word «agent» would stand. */
export function ExploreName({ mood, back }: { mood: Mood; back?: () => void }) {
  const look = useMainFace();
  const { motion } = useLook();
  const mark = useRef<SVGSVGElement>(null);
  function scatter() {
    if (motion !== 'full') {return;}
    mark.current?.querySelectorAll('rect').forEach((rect, i) => {
      const drift = word[i]?.drift;
      if (!drift || rect.getAnimations().length) {return;}
      rect.animate([{ translate: '0px 0px' }, { translate: drift, opacity: 0, offset: 0.45 }, { translate: '0px 0px' }], { duration: 1150, easing: 'cubic-bezier(.16, 1, .3, 1)' });
    });
  }
  const pixels = <svg ref={mark} className="x-word" viewBox={`0 0 ${width} 27.3`} aria-hidden="true">
    {word.map(cell => <rect key={cell.x + ':' + cell.y} x={cell.x * 4} y={cell.y * 4} width="3.3" height="3.3" rx=".7" opacity={cell.tone.toFixed(2)}/>)}</svg>;
  return <span className="x-title">
    {back ? <button type="button" aria-label="Explore" onClick={back}>{pixels}</button>
      : <h1><button type="button" aria-label="Explore" onClick={scatter}>{pixels}</button></h1>}
    <button type="button" aria-label="Change the character" title="Change the character" onClick={() => chooseFace()}><Face look={look} size={26} mood={mood} live/></button>
  </span>;
}
