import { isPageHidden } from '../shared/visibility';
// Opening animation of js/onboard50.js, limited to a single 120 ms fade.
import { $, $$ } from '../reference/core';
const EASE = 'cubic-bezier(.2,.8,.2,1)';
const still = () => isPageHidden() || document.documentElement.dataset.motion === 'calm' ||
  matchMedia('(prefers-reduced-motion: reduce)').matches;

export function entrance(box) {
  if (still()) {return;}
  const welcome = $('.o50-w',box);
  if (welcome) {$$('.o50-w__pet', box).forEach((p, j) => p.animate([
    { opacity: 0, transform: `translate(${(j % 2 ? 1 : -1) * 60}px, -40px) scale(.6)` },
    { opacity: 1, transform: 'none' }
  ], { duration: 900, delay: 200 + j * 160, easing: EASE, fill: 'backwards' }));}
  (welcome || $('.o50-step', box))?.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 120, easing: EASE });
}
