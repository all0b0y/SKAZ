  const SPRING_IN = 'linear(0, 0.0072, 0.0281, 0.0614, 0.1055 6.4%, 0.2196, 0.3567 13.6%, 0.5081 18.1%, 0.6585 23.2%, 0.7795 28.2%, 0.8762, 0.9476 39%, 0.9977 45%, 1.0279 52%, 1.0384 59%, 1.0326 68%, 1.0106 86%, 1)';
  /* r050: the owner found the opening slow and unclear. This spring leaves at once (a quarter of the way in 6%
     of the time), settles with a hint of give, and the window is sharp from the first frame — no blur on the box. */
  const SPRING_FAST = 'linear(0, 0.25 6%, 0.52 13%, 0.74 21%, 0.88 29%, 0.97 38%, 1.015 48%, 1.022 58%, 1.01 72%, 1)';
  const EASE_OUT = 'cubic-bezier(.4,0,.8,.3)';
// Motion's presence boundary also animates these elements. Cancelling its
// exit prevents the portal from unmounting. Only interrupt our own morph.
const morphs = new WeakMap();
function play(el, frames, timing) {
  const animation = el.animate(frames, timing);
  morphs.set(el, animation);
}
function stop(el) {
  morphs.get(el)?.cancel();
  morphs.delete(el);
}

  /* where the last press happened: dialogs grow out of it */
  let lastHit = null;
export function rememberOrigin(r) { lastHit = { r, at: performance.now() }; }
  document.addEventListener('pointerdown', (e) => {
    const t = e.target.closest?.('button, [data-act], a, .mi, [role=option]');
    if (t) lastHit = { r: t.getBoundingClientRect(), at: performance.now() };
  }, true);
  document.addEventListener('keydown', (e) => {
    if ((e.key === 'Enter' || e.key === ' ') && document.activeElement?.matches?.('button, [data-act]')) {
      lastHit = { r: document.activeElement.getBoundingClientRect(), at: performance.now() };
    }
  }, true);
  const fresh = () => (lastHit && performance.now() - lastHit.at < 1200 ? lastHit.r : null);

  /* clip the box down to a rectangle (in viewport px), with the rectangle's own corner radius */
  const insetFrom = (box, r, rad = 12) => {
    const b = box.getBoundingClientRect();
    const t = Math.max(0, r.top - b.top), l = Math.max(0, r.left - b.left);
    const rr = Math.max(0, b.right - r.right), bb = Math.max(0, b.bottom - r.bottom);
    return `inset(${t.toFixed(1)}px ${rr.toFixed(1)}px ${bb.toFixed(1)}px ${l.toFixed(1)}px round ${rad}px)`;
  };
  const FULL = (rad) => `inset(0px 0px 0px 0px round ${rad}px)`;
  const radiusOf = (el) => parseFloat(getComputedStyle(el).borderTopLeftRadius) || 14;


export function morphPopover(el, anchor, open) {
  if (!el || !anchor || !el.animate || document.hidden) return;
  stop(el);
  if (open) {
    const rad = radiusOf(el), a = anchor.getBoundingClientRect();
    const from = insetFrom(el, { left: a.left, right: a.right, top: a.top, bottom: a.bottom }, Math.min(a.height / 2, 14));
    const fromSide = el.getBoundingClientRect().top < a.top ? 'translateY(6px)' : 'translateY(-6px)';
    play(el, [{ clipPath: from, opacity: 0.85, transform: fromSide }, { clipPath: FULL(rad), opacity: 1, transform: 'none' }],
      { duration: 300, easing: SPRING_FAST });
    for (const kid of el.children) kid.animate([{ opacity: 0, transform: fromSide }, { opacity: 1, transform: 'none' }], { duration: 180, delay: 40, easing: 'cubic-bezier(.2,.8,.2,1)', fill: 'backwards' });
  } else {
    stop(el);
    const a = anchor.getBoundingClientRect();
    play(el, [{ clipPath: FULL(radiusOf(el)), opacity: 1, filter: 'blur(0)' },
      { clipPath: insetFrom(el, { left: a.left, right: a.right, top: a.top, bottom: a.bottom }, Math.min(a.height / 2, 14)), opacity: 0, filter: 'blur(2px)' }], { duration: 170, easing: EASE_OUT, fill: 'forwards' });
  }
}

const origins = new WeakMap();
export function morphDialog(box, open) {
  if (!box || !box.animate || document.hidden) return;
  const scrim = box.previousElementSibling;
  const r = open ? fresh() : origins.get(box);
  if (open && !r) {
    stop(box); stop(scrim);
    origins.delete(box);
    return;
  }
  if (open) {
    origins.set(box, r);
    stop(box); stop(scrim);
    play(scrim, [{ opacity: 0, backdropFilter: 'blur(0px)' }, { opacity: 1, backdropFilter: 'blur(2px)' }], { duration: 240, easing: 'ease-out' });
    const b = box.getBoundingClientRect();
    const sx = r.width / b.width, sy = r.height / b.height;
    const dx = r.left + r.width / 2 - (b.left + b.width / 2), dy = r.top + r.height / 2 - (b.top + b.height / 2);
    box.style.transformOrigin = '50% 50%';
    play(box, [{ transform: `translate(${dx}px, ${dy}px) scale(${Math.max(0.08, sx)}, ${Math.max(0.05, sy)})`, opacity: 0.6, borderRadius: '999px' },
      { transform: 'none', opacity: 1, borderRadius: getComputedStyle(box).borderRadius }], { duration: 360, easing: SPRING_FAST });
    for (const kid of box.children) kid.animate([{ opacity: 0, transform: 'translateY(6px)' }, { opacity: 1, transform: 'none' }], { duration: 200, delay: 90, easing: 'cubic-bezier(.2,.8,.2,1)', fill: 'backwards' });
  } else {
    stop(box); stop(scrim);
    const b = box.getBoundingClientRect();
    const to = r ? `translate(${r.left + r.width / 2 - (b.left + b.width / 2)}px, ${r.top + r.height / 2 - (b.top + b.height / 2)}px) scale(${Math.max(0.08, r.width / b.width)}, ${Math.max(0.05, r.height / b.height)})`
      : 'translateY(8px) scale(0.97)';
    play(scrim, [{ opacity: 1 }, { opacity: 0 }], { duration: 240, easing: 'ease-in', fill: 'forwards' });
    play(box, [{ transform: 'none', opacity: 1 }, { transform: to, opacity: 0 }], { duration: 200, easing: EASE_OUT, fill: 'forwards' })
  }
}
  let gooReady = false;
  const goo = () => {
    if (gooReady) return;
    gooReady = true;
    document.body.insertAdjacentHTML('beforeend', `<svg width="0" height="0" style="position:absolute" aria-hidden="true"><defs>
      <filter id="sk-goo"><feGaussianBlur in="SourceGraphic" stdDeviation="5" result="b"/><feColorMatrix in="b" mode="matrix" values="1 0 0 0 0  0 1 0 0 0  0 0 1 0 0  0 0 0 20 -9" result="g"/><feComposite in="SourceGraphic" in2="g" operator="atop"/></filter>
    </defs></svg>`);
  };

export function morphToast(el) {
  if (!el || !el.animate || document.hidden) return;
  goo();
  const btn = el.querySelector('.kb-toast__action');
    if (btn) el.style.setProperty('--bw', `${btn.offsetWidth + 18}px`);
    const w = el.offsetWidth, h = el.offsetHeight;
    const bg = el.querySelector('.t49-bg');
    const a = el.querySelector('.t49-a'), b = el.querySelector('.t49-b');
    const side = (w - h) / 2;
    el.animate([{ transform: 'translateY(-10px)', opacity: 0 }, { transform: 'none', opacity: 1, offset: 0.3 }, { transform: 'none', opacity: 1 }], { duration: 640, easing: SPRING_IN });
    a.animate([{ clipPath: `inset(0 ${side}px round ${h}px)` }, { clipPath: `inset(0 0 round ${h}px)` }], { duration: 560, delay: 60, easing: SPRING_IN, fill: 'backwards' });
    for (const kid of el.children) if (kid !== bg) kid.animate([{ opacity: 0, filter: 'blur(3px)' }, { opacity: 1, filter: 'blur(0)' }], { duration: 260, delay: 200, easing: 'ease-out', fill: 'backwards' });
    if (b) b.animate([{ transform: `translateX(-${Math.round(btn.offsetWidth * 0.9)}px) scale(.6)` }, { transform: 'none' }], { duration: 700, delay: 340, easing: SPRING_IN, fill: 'backwards' });
    if (btn) btn.animate([{ opacity: 0, transform: 'translateX(-8px)' }, { opacity: 1, transform: 'none' }], { duration: 300, delay: 520, easing: 'ease-out', fill: 'backwards' });
}
