import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { usePrefs, useServices } from '../state/context';
import { ANIMALS } from '../state/prefs';
import { Popover } from '../ui';
import { useMotionLevel } from '../ui/motionLevel';
import { mount, ORDER, thumbs } from './zoo49.js';
import { perch } from './perch50.js';

export function useZoo() {
  const enabled = usePrefs((s) => s.animals);
  const chosen = usePrefs((s) => s.species);
  const size = usePrefs((s) => s.animalSize);
  const count = usePrefs((s) => s.animalCount);
  const species = useMemo(() => ORDER.filter((_, i) => chosen === 'All' ||
    (Array.isArray(chosen) ? chosen.includes(ANIMALS[i]!) : chosen === ANIMALS[i])), [chosen]);
  return useMemo(() => ({ on: enabled, species, size: size.toLowerCase(), count: count.toLowerCase() }),
    [enabled, species, size, count]);
}

export function Perches() {
  const { species, on } = useZoo();
  const motion = useMotionLevel();
  const look = usePrefs((s) => s.theme + s.textSize);
  useEffect(() => {
    if (on && window.CanvasRenderingContext2D && window.Path2D) { return perch(document.body, species); }
  }, [species, on, motion, look]);
  return null;
}

export function AnimalPicker({ settings = false }: { settings?: boolean }) {
  const { prefs } = useServices();
  const cfg = useZoo();
  const [open, toggle] = useState(false);
  const [warning, warn] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);
  const set = prefs.getState().set;
  return <>
    <button ref={anchor} className={settings ? 'btn sm' : 'z9-open'} aria-haspopup="dialog" aria-expanded={open}
      onClick={() => toggle(!open)}>Animals</button>
    <Popover open={open} onClose={() => toggle(false)} anchorRef={anchor} label="Animals" className="z9w" width={412} placement="top-end">
      <div className="z9" ref={(el) => { if (el && window.Path2D) { thumbs(el); } }}>
        <div className="z9__on"><span className="z9__h">Animals on the home screen</span>
          <button className="switch" role="switch" aria-checked={cfg.on} aria-label="Animals on the home screen"
            onClick={() => set({ animals: !cfg.on })} /></div>
        <div className="z9__opts" data-off={!cfg.on ? '' : undefined} ref={(el) => el?.toggleAttribute('inert', !cfg.on)}>
          <div className="z9-chips" role="group" aria-label="Which animals">
            {ORDER.map((k, i) => <button key={k} className="z9-sp" aria-pressed={cfg.species.includes(k)} onClick={() => {
              const next = ANIMALS.filter((_, j) => cfg.species.includes(ORDER[j]!) !== (j === i));
              warn(!next.length);
              if (next.length) { set({ species: next.length === ANIMALS.length ? 'All' : next.length === 1 ? next[0]! : next }); }
            }}><canvas data-zoo-th={k} aria-hidden="true" /><span>{ANIMALS[i]}</span></button>)}
          </div>
          {warning && <p role="status">One kind of animal stays on the sheet</p>}
          <div className="z9__row"><span>Size</span>
            <div className="z9-seg" role="radiogroup" aria-label="Animal size">
              {(['S', 'M', 'L', 'XL'] as const).map((animalSize) => <button key={animalSize} role="radio"
                aria-checked={animalSize.toLowerCase() === cfg.size} onClick={() => set({ animalSize })}>{animalSize}</button>)}
            </div>
          </div>
          <div className="z9__row"><span>How many</span>
            <div className="z9-seg" role="radiogroup" aria-label="How many animals">
              {(['Few', 'Some', 'Many'] as const).map((animalCount) => <button key={animalCount} role="radio"
                aria-checked={animalCount.toLowerCase() === cfg.count} onClick={() => set({ animalCount })}>{animalCount}</button>)}
            </div>
          </div>
          <p className="z9__hint">Click an animal and it falls apart into its cells. Hold the cursor still and a butterfly lands. Once in a while SKAZ itself flies by.</p>
        </div>
      </div>
    </Popover>
  </>;
}

export function Animals() {
  const canvas = useRef<HTMLCanvasElement>(null);
  const cfg = useZoo();
  const motion = useMotionLevel();
  const size = usePrefs((s) => s.textSize);
  const engine = useRef<ReturnType<typeof mount>>(undefined);
  const latest = useRef(cfg);
  useLayoutEffect(() => {
    latest.current = cfg;
    engine.current?.set(cfg);
  }, [cfg]);
  useLayoutEffect(() => {
    const home = canvas.current?.closest<HTMLElement>('.hm');
    if (!home) { return; }
    engine.current = mount(home, latest.current);
    return () => { engine.current?.stop(); engine.current = undefined; };
  }, [motion, size]);
  return <>
    <div className="h8-stage h8-zoo" aria-hidden="true"><canvas ref={canvas} className="h8-cv" /></div>
    <AnimalPicker />
  </>;
}

export function AnimalChips(){
  const cfg=useZoo();
  const {prefs}=useServices();
  const set=prefs.getState().set;
  const [warning,warn]=useState(false);
  return <div ref={el=>{if(el&&window.Path2D){thumbs(el);}}}>
          <div className="z9-chips" role="group" aria-label="Which animals">
            {ORDER.map((k, i) => <button key={k} className="z9-sp" aria-pressed={cfg.species.includes(k)} onClick={() => {
              const next = ANIMALS.filter((_, j) => cfg.species.includes(ORDER[j]!) !== (j === i));
              warn(!next.length);
              if (next.length) { set({ species: next.length === ANIMALS.length ? 'All' : next.length === 1 ? next[0]! : next }); }
            }}><canvas data-zoo-th={k} aria-hidden="true" /><span>{ANIMALS[i]}</span></button>)}
          </div>
          {warning && <p role="status">One kind of animal stays on the sheet</p>}
  </div>;
}
