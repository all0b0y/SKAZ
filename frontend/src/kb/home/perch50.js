/* r050 «Бумага», round 8 · the animals outside the home screen. Only the species that are switched on, drawn by the
   same engine as the home (sprite: the vector drawing sampled into cells), just smaller.
   - [data-perch] anywhere (empty screens, Study, onboarding): one animal sits there and breathes — wings fold and
     open now and then, a jellyfish bobs, a koi turns in place. Hover and it lifts off a little; it settles back.
   - Window edges: once in a while a butterfly or moth lands on a page title or a side heading, stays a while and flies
     off when the cursor comes near. #perch=1 brings one at once.
   Cost: one shared loop at 15 frames a second for everything visible; nothing runs when no perch is on screen, while
   the window is hidden, in calm motion, or after 45 s without a pointer move. Turning animals off removes them all. */
import { $$, scale, calm } from './home48.js';
import { SPECIES, sprite } from './zoo49.js';

export function perch(app, enabled) {
  const life = new AbortController();
  const species = () => enabled;
  const TAU = Math.PI * 2;
  const live = new Set();
  let raf = 0, lastMove = performance.now(), lastT = 0;
  const dark = () => getComputedStyle(document.documentElement).colorScheme === 'dark';
  const seeded = (n) => { let x = n * 9301 + 49297; return () => ((x = (x * 9301 + 49297) % 233280) / 233280); };

  /* how each kind rests: ph is the drawing's wing-beat phase (0..1), the rest is placement */
  const REST = {
    butterfly: (t, p) => (p.lift > 0 ? (t * 2.6) % 1 : 0.42 + 0.08 * Math.sin(t * 0.9 + p.seed) + (Math.sin(t * 0.23 + p.seed) > 0.93 ? 0.35 : 0)),
    moth: (t, p) => (p.lift > 0 ? (t * 3) % 1 : 0.45 + 0.05 * Math.sin(t * 1.1 + p.seed)),
    dragonfly: (t, p) => (p.lift > 0 ? (t * 7) % 1 : 0.02 * Math.sin(t * 9)),
    jelly: (t) => (t * 0.45) % 1,
    koi: (t) => (t * 0.6) % 1,
    crane: (t) => 0.3 + 0.1 * Math.sin(t * 0.8),
  };

  function make(host, opts = {}) {
    const list = species();
    if (!list.length) return null;
    const R = seeded((host.dataset.seed | 0) || Math.floor(Math.random() * 1000));
    const k = opts.k && list.includes(opts.k) ? opts.k : list[Math.floor(R() * list.length)];
    const cs = Number(host.dataset.cell) || opts.cs || 5;
    const cells = Number(host.dataset.size) || opts.size || 13;
    const span = cells * SPECIES[k].span;
    const W = Math.ceil(span * cs * 1.5), H = Math.ceil(span * cs * 1.25);
    const cv = document.createElement('canvas');
    cv.className = 'p50__cv';
    const dpr = Math.min(2, devicePixelRatio || 1);
    cv.width = W * dpr; cv.height = H * dpr; cv.style.width = `${W}px`; cv.style.height = `${H}px`;
    host.replaceChildren(cv);
    host.dataset.k = k;
    const p = { host, cv, ctx: cv.getContext('2d'), dpr, W, H, cs,
      cr: { k, vi: Math.floor(R() * 3), x: W / 2, y: H / 2, size: cells * SPECIES[k].span, ph: 0, th: (R() - 0.5) * 0.3, vx: R() > 0.5 ? 1 : -1 },
      seed: R() * TAU, lift: 0, liftY: 0, visible: true, k };
    host.addEventListener('pointerenter', () => { if (!calm()) { p.lift = 1.6; wake(); } }, { signal: life.signal });
    return p;
  }

  function paint(p, t) {
    const { ctx, W, H, dpr, cr } = p;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    const rest = REST[cr.k] || REST.butterfly;
    cr.ph = calm() ? 0.45 : rest(t, p);
    const bob = cr.k === 'jelly' ? Math.sin(t * 0.9 + p.seed) * 3 : cr.k === 'koi' ? 0 : 0;
    p.liftY += ((p.lift > 0 ? -H * 0.18 : 0) - p.liftY) * 0.18;
    cr.y = H / 2 + bob + p.liftY;
    cr.th = cr.k === 'koi' ? Math.sin(t * 0.7 + p.seed) * 0.35 : p.lift > 0 ? Math.sin(t * 3) * 0.12 : cr.th * 0.95;
    sprite(ctx, cr, p.cs, dark(), W, H);
  }

  function tick(now) {
    raf = 0;
    if (document.hidden || calm()) return;
    if (now - lastT < 62) { raf = requestAnimationFrame(tick); return; }   // ~15 fps is plenty for a resting animal
    const dt = (now - lastT) / 1000;
    lastT = now;
    let any = false;
    for (const p of live) {
      if (!p.host.isConnected) { io?.unobserve(p.host); live.delete(p); continue; }
      if (!p.visible) continue;
      any = true;
      p.lift = Math.max(0, p.lift - dt);
      paint(p, now / 1000);
    }
    edgeTick(now, dt);
    if ((any || edge) && now - lastMove < 45000) raf = requestAnimationFrame(tick);
  }
  const wake = () => { if (!raf && !calm()) raf = requestAnimationFrame(tick); };

  const io = 'IntersectionObserver' in window ? new IntersectionObserver((es) => {
    for (const e of es) for (const p of live) if (p.host === e.target) p.visible = e.isIntersecting;
    wake();
  }) : null;

  function scan(root = document) {
    for (const host of $$('[data-perch]:not([data-perched])', root)) {
      host.dataset.perched = '1';
      const p = make(host, { k: host.dataset.perch !== 'auto' ? host.dataset.perch : null });
      if (!p) { host.dataset.perched = 'none'; continue; }
      live.add(p);
      io?.observe(host);
      paint(p, performance.now() / 1000);
    }
    wake();
  }
  /* ---------------------------------------------------------------- the window's edges: a visitor */
  let edge = null, edgeTimer = 0;
  /* r051: only the side panel's head — the visitor lands in the gap between the title and the head's buttons («+» and the like) */
  const EDGE_TARGETS = '.kb-side .sd-head h2, .kb-side .sd-head h1';
  const TILT = -14;   // degrees, leaning towards the title
  function edgeCome(force = false) {
    if (edge || calm() || document.hidden) return;
    const flyers = species().filter((k) => k === 'butterfly' || k === 'moth' || k === 'dragonfly');
    if (!flyers.length) return;
    const targets = $$(EDGE_TARGETS).filter((el) => { const r = el.getBoundingClientRect(); return r.width > 40 && r.top > 30 && r.top < innerHeight - 80 && el.offsetParent; });
    if (!targets.length) return;
    const el = force ? targets[0] : targets[Math.floor(Math.random() * targets.length)];
    const r = el.getBoundingClientRect();
    const k = flyers[Math.floor(Math.random() * flyers.length)];
    const z = scale(), cs = 3, cells = 10, span = cells * SPECIES[k].span, W = Math.ceil(span * cs * 1.5), H = Math.ceil(span * cs * 1.3);
    const cv = document.createElement('canvas');
    cv.className = 'p50-edge';
    const dpr = Math.min(2, devicePixelRatio || 1);
    cv.width = Math.ceil(W * dpr * z); cv.height = Math.ceil(H * dpr * z); cv.style.width = `${W * z}px`; cv.style.height = `${H * z}px`;   // r051: as big as the interface size
    document.body.append(cv);
    const range = document.createRange();
    range.selectNodeContents(el);
    const tr = range.getBoundingClientRect();
    const btn = [...(el.parentElement?.children || [])].find((c) => c !== el && c.matches('button, .ib, [data-act]')) || el.parentElement?.querySelector('button');
    const gapL = Math.min(tr.right, r.right), gapR = btn ? btn.getBoundingClientRect().left : gapL + 90;
    if (gapR - gapL < W * z * 0.7) { cv.remove(); return; }   // no room in this head
    const sx = (gapL + gapR) / 2, sy = (tr.top || r.top) + (tr.height || r.height) / 2;   // between the title and the button, level with the title
    const from = { x: innerWidth + 40, y: sy - 160 - Math.random() * 120 };
    edge = { el, cv, ctx: cv.getContext('2d'), dpr, W, H, cs, k, t0: performance.now(), state: 'in', from, at: { x: sx, y: sy }, x: from.x, y: from.y, stay: force ? 60000 : 16000 + Math.random() * 12000,
      z, tilt: 0, flapAt: 0, cr: { k, vi: Math.floor(Math.random() * 3), x: W / 2, y: H / 2, size: span, ph: 0, th: 0, vx: -1 } };
    wake();
  }
  function edgeAway(now = false) {
    if (!edge) return;
    if (now || calm()) { edge.cv.remove(); edge = null; return; }
    if (edge.state !== 'out') { edge.state = 'out'; edge.t0 = performance.now(); edge.from = { x: edge.x, y: edge.y }; edge.to = { x: edge.x + 220 + Math.random() * 200, y: -120 }; }
  }
  function edgeTick(now, dt) {
    if (!edge) return;
    const e = edge, t = (now - e.t0) / 1000;
    if (!e.el.isConnected) { edgeAway(); }
    const ease = (u) => 1 - (1 - u) ** 3;
    if (e.state === 'in') {
      const u = Math.min(1, t / 2.4), q = ease(u);
      e.x = e.from.x + (e.at.x - e.from.x) * q + Math.sin(u * TAU * 1.5) * 26 * (1 - u);
      e.y = e.from.y + (e.at.y - e.from.y) * q + Math.sin(u * TAU) * 18 * (1 - u);
      e.cr.ph = (t * 2.6) % 1;
      e.tilt = TILT * q;
      if (u >= 1) { e.state = 'sit'; e.t0 = now; }
    } else if (e.state === 'sit') {
      const tt = now / 1000;
      if (!e.flapAt) e.flapAt = tt + 1.5 + Math.random() * 3;
      if (tt >= e.flapAt && tt < e.flapAt + 0.85) e.cr.ph = ((tt - e.flapAt) * 3.4) % 1;   // a short flap
      else { if (tt >= e.flapAt + 0.85) e.flapAt = tt + 3.5 + Math.random() * 5.5; e.cr.ph = 0.3; }   // wings half-folded at rest
      e.tilt = TILT;
      if (t * 1000 > e.stay) edgeAway();
    } else {
      const u = Math.min(1, t / 1.8), q = u * u;
      e.x = e.from.x + (e.to.x - e.from.x) * q; e.y = e.from.y + (e.to.y - e.from.y) * q + Math.sin(u * 9) * 10;
      e.cr.ph = (t * 3) % 1;
      if (u >= 1) { e.cv.remove(); edge = null; return; }
    }
    if (e.state === 'out') e.tilt *= 0.9;
    e.cv.style.transform = `translate(${(e.x - e.W * e.z / 2).toFixed(1)}px, ${(e.y - e.H * e.z / 2).toFixed(1)}px) rotate(${e.tilt.toFixed(1)}deg)`;
    const { ctx, W, H } = e;
    ctx.setTransform(e.dpr * e.z, 0, 0, e.dpr * e.z, 0, 0);
    ctx.clearRect(0, 0, W, H);
    sprite(ctx, e.cr, e.cs, dark(), W, H);
  }
  /* the cursor comes near: off it goes */
  document.addEventListener('pointermove', (ev) => {
    lastMove = performance.now();
    if (edge && edge.state === 'sit' && Math.hypot(ev.clientX - edge.x, ev.clientY - edge.y) < 90) edgeAway();
    if (!raf && (live.size || edge)) wake();
  }, { passive: true, signal: life.signal });
  const schedule = () => {
    clearTimeout(edgeTimer);
    edgeTimer = setTimeout(() => { if (performance.now() - lastMove < 40000 && app.dataset.section !== 'chats') edgeCome(); schedule(); }, 70000 + Math.random() * 60000);
  };

  const observer = new MutationObserver((ms) => {
      for (const m of ms) for (const n of m.addedNodes) if (n.nodeType === 1 && (n.matches('[data-perch]') || n.querySelector('[data-perch]'))) { scan(n.parentElement || n); return; }
  });
  observer.observe(app, { childList: true, subtree: true });
  scan(app);
  if (!calm()) schedule();
  document.addEventListener('visibilitychange', wake, { signal: life.signal });
  return () => {
    observer.disconnect();
    life.abort();
    io?.disconnect();
    clearTimeout(edgeTimer);
    cancelAnimationFrame(raf);
    edgeAway(true);
    for (const p of live) p.host.replaceChildren();
    for (const host of $$('[data-perched]', app)) host.removeAttribute('data-perched');
  };
}
