import { useRef, useState } from 'react';
import { usePrefs, useServices } from '../state/context';
import { ANIMALS } from '../state/prefs';
import type { Species } from '../state/prefs';
import { Button, Popover, Segmented } from '../ui';
import './animals.css';

// Each digit is an ink density. Combine cells of the same density into one path.
const patterns: Record<Species, Array<string>> = {
  Butterflies: [
    '32...1.1...23', '242...3...242', '13342.4.24331', '.22443434422.', '..133444331..',
    '...2344432...', '..341343143..', '..234.4.432..', '...12...21...',
  ],
  Moths: [
    '....1...1....', '.....313.....', '...2234322...', '..233343332..', '.34224342243.',
    '2431134311342', '1233344433321', '.1432.3.2341.', '...2..2..2...',
  ],
  Jellyfish: [
    '....12221....', '...2312123...', '..312343212..', '.23133213332.', '.34344444443.',
    '..2.313.23...', '.1..2.1..2.1.', '..1.3..1.2...', '...2.1.2..1..', '..1..2..1....', '.....1..1....',
  ],
  Dragonflies: [
    '........211..', '...12..12....', '...123.3.....', '.....343..112', '....23433221.',
    '..444.323....', '23....2123...', '......2..21..', '......1...1..',
  ],
  Koi: [
    '.........11..', '..1221...132.', '.243322...231', '342312431232.', '2234422343...',
    '.122322.1321.', '...21.....32.', '...........1.',
  ],
  Cranes: [
    '...........12', '........1223.', '......12343..', '.....12243...', '...1.2332....',
    '1343212433...', '.....12221231', '......13.1...', '......2...1..', '.....2.....1.',
  ],
};

function path(rows: Array<string>, density: number) {
  return rows.map((row, y) => Array.from(row).map((c, x) =>
    Number(c) === density ? 'M' + x * 12 + ' ' + y * 12 + 'h10v10h-10z' : '').join('')).join('');
}

const shapes = new Map(ANIMALS.map((name) => [name, [1, 2, 3, 4].map((d) => path(patterns[name], d))]));

function Animal({ kind }: { kind: Species }) {
  return <svg aria-hidden="true" viewBox="0 0 156 132" fill="currentColor">
    {shapes.get(kind)?.map((d, i) => <path key={i} d={d} opacity={(i + 1) * .18} />)}
  </svg>;
}

const cycle = [ANIMALS[0], ANIMALS[5], ANIMALS[1], ANIMALS[3], ANIMALS[4], ANIMALS[2]];
const places = [[22, 9], [84, 12], [12, 86], [69, 93], [4, 27], [97, 38], [58, 9], [44, 88], [92, 85], [2, 54],
  [33, 97], [96, 5], [38, 7], [78, 77], [4, 72], [66, 24]];

export function Animals() {
  const { prefs } = useServices();
  const enabled = usePrefs((s) => s.animals);
  const species = usePrefs((s) => s.species);
  const size = usePrefs((s) => s.animalSize);
  const count = usePrefs((s) => s.animalCount);
  const set = prefs.getState().set;
  const [open, toggle] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);
  return <>
    {enabled && <div className="kb-animals" aria-hidden="true" data-size={size}>
      {places.slice(0, { Few: 4, Some: 10, Many: 16 }[count]).map(([left, top], i) => {
        const kind = species === 'All' ? cycle[i % cycle.length] ?? ANIMALS[0] : species;
        return <span key={i} data-animal={kind} style={{ left: left + '%', top: top + '%' }}
          onPointerDown={(e) => {
            if (document.hidden || prefs.getState().motion === 'off' || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) { return; }
            e.currentTarget.querySelectorAll('path').forEach((part, j) => {
              const shift = (j - 1.5) * 12;
              part.animate?.([{ transform: 'none' }, { transform: 'translate(' + shift + 'px, ' + (j % 2 ? 20 : -20) + 'px)', opacity: .1 },
                { transform: 'none' }], { duration: 470, easing: 'ease-out' });
            });
          }}><Animal kind={kind} /></span>;
      })}
    </div>}
    <button ref={anchor} type="button" className="kb-animals-button" onClick={() => toggle(!open)}
      aria-expanded={open}>Animals</button>
    <Popover open={open} onClose={() => toggle(false)} anchorRef={anchor} label="Animals on the home screen"
      width={410} scope="window">
      <div className="kb-animals-menu">
        <label>Animals on the home screen<input type="checkbox" role="switch" checked={enabled}
          onChange={() => set({ animals: !enabled })} /></label>
        <div className="kb-animals-kinds">{ANIMALS.map((kind) =>
          <Button key={kind} aria-pressed={species === 'All' || species === kind}
            onClick={() => set({ animals: true, species: species === kind ? 'All' : kind })}>
            <Animal kind={kind} />{kind}
          </Button>)}</div>
        <div>Size<Segmented label="Animal size" value={size} onChange={(animalSize) => set({ animalSize })}
          options={(['S', 'M', 'L', 'XL'] as const).map((value) => ({ value, label: value }))} /></div>
        <div>How many<Segmented label="How many" value={count} onChange={(animalCount) => set({ animalCount })}
          options={(['Few', 'Some', 'Many'] as const).map((value) => ({ value, label: value }))} /></div>
        <p className="kb-muted">Pick one kind. Choose it again to show them all.</p>
      </div>
    </Popover>
  </>;
}
