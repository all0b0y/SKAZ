import { useUi } from '../state/context';
import { Icon } from '../ui';
import { useLayoutEffect, useRef } from 'react';
import { useMotionLevel, useStillIndicators } from '../ui/motionLevel';
import type { ReactNode } from 'react';

export function PaperMast({ title, meta, heading = false }: { title: string; meta?: ReactNode; heading?: boolean }) {
  const history = useUi(s => s.docHistory.at(-1));
  const prior = history?.view;
  const back = useUi(s => s.goBack);
  const mast = useRef<HTMLElement>(null);
  const motion = useMotionLevel();
  const still = useStillIndicators();
  useLayoutEffect(() => {
    const paper = mast.current?.closest('article');
    const app = paper?.closest<HTMLElement>('.kb-app');
    if (!paper || !app || still || app.dataset.readerInput !== 'pointer') { return; }
    const offsets = [0, 45, 80, 105, 125, 140];
    const frames = motion === 'full' ? [{ opacity: 0, transform: 'translateY(6px)' }, { opacity: 1, transform: 'none' }]
      : [{ opacity: 0 }, { opacity: 1 }];
    const animations = Array.from(paper.children).slice(0, offsets.length).map((child, i) => child.animate?.(frames, {
      delay: motion === 'full' ? offsets[i] : 0, duration: motion === 'full' ? 260 : 160,
      easing: 'cubic-bezier(.23,1,.32,1)', fill: 'backwards',
    }));
    const stop = () => animations.forEach(a => a?.cancel());
    app.addEventListener('keydown', stop, true);
    return () => { app.removeEventListener('keydown', stop, true); stop(); };
  }, [motion, still]);
  const fromConcept = history?.returnFocus && typeof history.returnFocus === 'object' && 'sourceCard' in history.returnFocus;
  const previous = prior?.kind === 'sources' ? 'Sources' : prior?.kind === 'doc'
    ? (prior.target.type === 'material' ? 'Material' : fromConcept ? 'Concept' : 'Wiki') : null;
  return <header ref={mast} className="kb-paper-mast">
    {heading ? <h2 className="kb-doc__title">{title}</h2> : <strong>{title}</strong>}
    {previous && <button type="button" aria-label={'Back to ' + previous} onClick={back}><Icon name="chevronLeft" size={12}/>{previous}</button>}
    {meta && <small>{meta}</small>}
  </header>;
}
