// home48.js. A mounted sheet owns its animation loop, resize and theme observers.
export const $ = (selector, root = document) => root.querySelector(selector);
export const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
export const calm = () => $('.kb-app')?.dataset.motion !== 'full';
export const scale = () => Number(getComputedStyle(document.documentElement).getPropertyValue('--type-scale')) || 1;
const nextFrame = (fn) => requestAnimationFrame(fn);
const cancelFrame = (id) => cancelAnimationFrame(id);
function seeded(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
/* One mounted home's lifetime: listeners share its signal; alive() aborts everything once the home has left the page. */
function life(hm) {
  const ac = new AbortController();
  const L = {
    signal: ac.signal,
    alive() {
      if (!ac.signal.aborted && hm.isConnected) return true;
      if (!ac.signal.aborted) ac.abort();
      return false;
    },
    on(t, type, fn, o = {}) { t.addEventListener(type, fn, { ...o, signal: ac.signal }); },
    stop() { ac.abort(); },
    last: performance.now(),    // last sign of a person: pointer or key
  };


  L.on(hm, 'pointermove', () => { L.last = performance.now(); L.wakeAll?.(); }, { passive: true });
  L.on(hm, 'keydown', () => { L.last = performance.now(); L.wakeAll?.(); });
  return L;
}
const IDLE_S = 45;   // after this long without a pointer or a key the animation sleeps until someone moves
const idle = (L) => (performance.now() - L.last) / 1000 > IDLE_S;

/* A requestAnimationFrame loop: fn(t, dt) returns false to sleep; wake() restarts it. fps may be a function. */
function loop(L, fn, fps = 60, { wakeOnActivity = true } = {}) {
  let raf = 0, last = 0, running = false;
  const step = (now) => {
    raf = 0;
    if (!L.alive() || document.hidden) { running = false; return; }
    const cap = typeof fps === 'function' ? fps() : fps;
    if (last && now - last < 1000 / cap - 2) { raf = nextFrame(step); return; }
    const dt = last ? Math.min(0.1, (now - last) / 1000) : 1 / cap;
    last = now;
    if (fn(now / 1000, dt) === false) { running = false; last = 0; return; }
    raf = nextFrame(step);
  };
  const wake = () => { if (running || calm() || document.hidden || !L.alive()) return; running = true; last = 0; raf = nextFrame(step); };
  L.on(document, 'visibilitychange', () => { if (!document.hidden) wake(); });
  L.signal.addEventListener('abort', () => { if (raf) cancelFrame(raf); running = false; });
  if (wakeOnActivity) { const prev = L.wakeAll; L.wakeAll = () => { prev?.(); wake(); }; }
  return { wake };
}

/* Canvas sized to its box (layout size, so entrance transforms don't skew it), device pixels capped at 2. */
function fit(cv) {
  const w = Math.max(1, cv.clientWidth), h = Math.max(1, cv.clientHeight);
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const W = Math.round(w * dpr), H = Math.round(h * dpr);
  if (cv.width !== W || cv.height !== H) { cv.width = W; cv.height = H; }
  const ctx = cv.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w, h, dpr };
}
function onResize(L, el, fn) {
  let raf = 0;
  const ro = new ResizeObserver(() => {
    if (!L.alive()) { ro.disconnect(); return; }
    cancelFrame(raf);
    raf = nextFrame(fn);
  });
  ro.observe(el);
  L.signal.addEventListener('abort', () => { cancelFrame(raf); ro.disconnect(); });
}
/* Token colours as canvas can use them: a probe resolves light-dark() for the current theme. */
function colours(host, map) {
  const probe = document.createElement('i');
  probe.style.cssText = 'position:absolute;width:0;height:0;overflow:hidden;visibility:hidden;pointer-events:none';
  host.appendChild(probe);
  const out = {};
  for (const [k, v] of Object.entries(map)) { probe.style.color = v; out[k] = getComputedStyle(probe).color; }
  probe.remove();
  return out;
}
function onTheme(L, fn) {
  const mo = new MutationObserver(() => { if (L.alive()) fn(); });
  mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'data-accent', 'data-base'] });
  L.signal.addEventListener('abort', () => mo.disconnect());
}
const rgbOf = (c) => (c.match(/[\d.]+/g) || [0, 0, 0]).slice(0, 3).map(Number);
const typing = (hm) => { const f = $('.cmp__field', hm); return !!f && document.activeElement === f && f.textContent.length > 0; };


export { seeded, life, loop, idle, fit, onResize, colours, onTheme, rgbOf, typing };
