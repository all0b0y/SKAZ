/* Guests on the start page of Explore: SKAZ's own animals that come by while the character waits. One at a time.
   A butterfly or a moth sits down next to the character and stays until the cursor scares it; a dragonfly flies past; a crane walks by on the edge of the field.
   Which animals may come is the setting Animals (fish and jellyfish live in water, so they do not). At calm motion one of them sits still. */
const GUESTS = (() => {
  const CS = 3, SPAN = { butterfly: 19, moth: 17, dragonfly: 24 }, KINDS = ['butterfly', 'dragonfly', 'moth', 'crane'];
  /* the resting crane of the app's loader, without its legs: here they walk */
  const BODY = ['                 rrr', '                wrrrk', '               swkkkkoooo', '               wkkkkooooooooo', '               wkk    ooo', '               swk', '                wkk', '                swkk', '                 wkk', '                 wkk',
    '                swkk', '        sssss  swwk', '      sswwwwwsswwkk', '     swwwwwwwwwwwk', '    gwwwwwwwwwwwws', '   kgswwwwwwwwwss', '  kkggsswwwwsssg', ' kkkgkgssssssgg', 'kkkgk  gggggg', 'kk k'];
  const INK = [{ r: '#e04a3f', w: '#e4e4da', s: '#adb9c5', k: '#303647', g: '#616d7b', o: '#b37c40' }, { r: '#e04a3f', w: '#f6f3e8', s: '#bdc4cb', k: '#858fa1', g: '#a1abba', o: '#e9b777' }];
  const HIP = 18, SOLE = 28, STEP = 4, WIDE = 30, SEED = [...Array(4096)].map((_, i) => rand(i * 3 + 11));
  const ease = (p) => p * p * (3 - 2 * p), mix = (a, b, p) => a + (b - a) * p, span = (a, b) => a + Math.random() * (b - a);
  let cv = null, g = null, W = 0, H = 0, one = null, raf = 0, last = 0, acc = 0, nextAt = 0, before = '', alive = performance.now(), mouse = { x: -999, y: -999, dx: 0, dy: 0, at: 0 }, look = '';

  /** Where things are, in the canvas's own pixels: the character and the upper edge of the field, which is the ground. */
  function place() {
    const b = cv.getBoundingClientRect(), f = $('.hero-f')?.getBoundingClientRect(), c = $('.hero-c .cmp')?.getBoundingClientRect(); if (!f || !c) return null;
    return { x: f.left + f.width / 2 - b.left, y: f.top + f.height / 2 - b.top, edge: c.top - b.top, left: c.left - b.left, right: c.right - b.left, mx: mouse.x - b.left, my: mouse.y - b.top };
  }
  const path = (p, [a, b, c, d]) => { const q = 1 - p; return [0, 1].map((i) => q * q * q * a[i] + 3 * q * q * p * b[i] + 3 * q * p * p * c[i] + p * p * p * d[i]); };
  /** Fly along a curve; the flutter fades out towards the end when it lands. */
  const fly = (points, sec, then, land) => Object.assign(one, { state: 'fly', points, sec, p: 0, then, land });

  function arrive(kind) {
    const s = place(); if (!s) return;
    const dark = isDark(), side = Math.random() < .5 ? -1 : 1; before = kind;
    one = { kind, side, cr: { k: kind, vi: Math.floor(Math.random() * 3), x: -90, y: 40, size: SPAN[kind] || 0, ph: 0, th: 0, vx: -side }, t: 0, seed: Math.random() * 9, dark };
    if (kind === 'crane') { one.dir = side; one.from = side > 0 ? s.left + 20 : s.right - 20; one.to = side > 0 ? s.right - 20 : s.left + 20; one.x = one.from; one.walked = 0; one.pace = 1; one.state = 'gather'; one.stop = s.x - side * span(126, 146); return; }
    const out = (d) => (d < 0 ? -60 : W + 60);
    if (kind === 'dragonfly') {   // three darts with a pause in the air between them
      const a = [out(side), span(.25, .6) * s.y], b = [s.x + side * span(130, 190), s.y - span(10, 60)], c = [s.x - side * span(40, 90), s.y - span(84, 100)], d = [out(-side), span(.2, .7) * s.y];
      one.legs = [[a, b, 1.5], [b, c, .8], [c, d, 1.5]]; dart(); return;
    }
    /* sits down beside the character, on the side where the cursor is not */
    let to = side; const near = (d) => Math.hypot(s.mx - (s.x + d * 135), s.my - s.edge) < 120; if (near(to)) to = -to;
    const spot = [Math.max(s.left + 34, Math.min(s.right - 34, s.x + to * span(112, 168))), s.edge - SPAN[kind] * CS * .24];
    fly([[out(to), span(.1, .5) * s.y], [mix(out(to), s.x, .5), -20], [s.x + to * 60, s.y - 120], spot], 4.2, () => { one.state = 'sit'; one.stay = span(28, 45); }, true);
  }
  function dart() { const leg = one.legs.shift(); if (!leg) { one = null; return; } const [a, b, sec] = leg; one.cr.vx = b[0] - a[0]; fly([a, [mix(a[0], b[0], .4), a[1]], [mix(a[0], b[0], .8), b[1]], b], sec, () => { one.state = 'hover'; one.left = one.legs.length ? span(.9, 1.7) : 0; }); }
  function scare() {
    const s = place(), c = one.cr; if (!s) return;
    if (one.kind === 'crane') { one.pace = 2.5; one.rest = 0; one.stop = null; return; }
    const d = c.x >= s.mx ? 1 : -1, end = [c.x + d * span(260, 420), -70]; one.scared = true; c.vx = d;
    fly([[c.x, c.y], [c.x + d * 20, c.y - 90], [c.x + d * 150, c.y - 60], end], one.kind === 'dragonfly' ? .9 : 1.9, () => { one = null; });
    if (one.legs) one.legs = [];
  }

  /** Is the cursor near the guest, or has it just swept past it: the shortest way from the guest to the cursor's last stretch. */
  function close(s) {
    if (one.scared || one.pace > 1 || (one.state === 'fly' && one.p < .45) || one.state === 'gather' || one.state === 'melt') return false;
    const [x, y, r] = one.kind === 'crane' ? [one.x, s.edge - 45, 74] : [one.cr.x, one.cr.y, one.kind === 'dragonfly' ? 84 : 72];
    const ax = s.mx - mouse.dx, ay = s.my - mouse.dy, l = mouse.dx ** 2 + mouse.dy ** 2, k = l ? Math.max(0, Math.min(1, ((x - ax) * mouse.dx + (y - ay) * mouse.dy) / l)) : 0;
    return Math.hypot(ax + mouse.dx * k - x, ay + mouse.dy * k - y) < r;
  }
  function move(dt) {
    const s = place(), c = one.cr; if (!s) return; one.t += dt;
    if (one.kind === 'crane') return walk(dt, s);
    if (close(s)) scare();
    if (one.state === 'fly') {
      one.p = Math.min(1, one.p + dt / one.sec); const p = one.scared ? one.p ** 1.25 : ease(one.p), [x, y] = path(p, one.points), calmDown = one.land ? 1 - one.p ** 3 : 1, k = one.kind === 'dragonfly' ? .2 : 1;
      const nx = x + Math.sin(one.t * 5.1 + one.seed) * 9 * calmDown * k, ny = y + Math.sin(one.t * 8.3 + one.seed * 2) * 12 * calmDown * k;
      if (dt) c.th += (Math.max(-.45, Math.min(.45, (nx - c.x) / dt / 420)) * (one.land ? calmDown : 1) - c.th) * Math.min(1, dt * 6);
      c.x = nx; c.y = ny; c.ph += dt * (one.kind === 'dragonfly' ? 7 : one.scared ? 4.6 : 2.7); if (one.p >= 1) one.then();
    } else if (one.state === 'hover') {
      c.y += Math.sin(one.t * 7) * 9 * dt; c.x += Math.sin(one.t * 3.1) * 8 * dt; c.th *= .9; c.ph += dt * 7; one.left -= dt; if (one.left <= 0) dart();
    } else {   // sits: the wings open and close slowly
      c.th *= .9; c.ph = .42 + .1 * Math.sin(one.t * 1.1 + one.seed) + (Math.sin(one.t * .5 + one.seed) > .9 ? .3 : 0); one.stay -= dt; if (one.stay <= 0) scare();
    }
  }
  function walk(dt, s) {
    if (one.state === 'gather') { one.seen = Math.min(1, one.t / .8); if (one.seen >= 1) one.state = 'walk'; return; }
    if (one.state === 'melt') { one.seen -= dt / .7; if (one.seen <= 0) one = null; return; }
    if (close(s)) scare();
    if (one.rest > 0) { one.rest -= dt; return; }
    const go = 34 * one.pace * dt; one.x += one.dir * go; one.walked += go;
    if (one.stop != null && (one.x - one.stop) * one.dir >= 0) { one.stop = null; one.rest = span(2.2, 3.2); }   // looks at the character and goes on
    if ((one.x - one.to) * one.dir >= 0) { one.state = 'melt'; one.seen = 1; }
  }

  /** The crane is drawn cell by cell; while it gathers or melts, the cells are on their way. */
  function crane(edge) {
    const ink = INK[one.dark ? 1 : 0], still = one.rest > 0, ph = one.walked / (STEP * 4 * CS), nod = still ? (Math.sin(one.t * 2.2) > .55 ? 1 : 0) : ph % .5 < .25 ? 1 : 0, bob = !still && ph % .5 > .38 ? 1 : 0, dots = [];
    const leg = (hip, q, col) => {
      let fx = hip, fy = SOLE, up = 0;
      if (!still) { q = ((q % 1) + 1) % 1; if (q < .5) fx = hip + STEP - q * 4 * STEP; else { const k = (q - .5) * 2; fx = hip - STEP + ease(k) * 2 * STEP; up = Math.sin(k * Math.PI); fy = SOLE - up * 3.4; } }
      const kx = (hip + fx) / 2 - .6 - up * 2.6, ky = (HIP + fy) / 2 - up * .6;
      const line = (x0, y0, x1, y1) => { const n = Math.ceil(Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0))); for (let i = 0; i <= n; i++) dots.push([Math.round(mix(x0, x1, i / n)), Math.round(mix(y0, y1, i / n)), col]); };
      line(hip, HIP, kx, ky); line(kx, ky, fx, fy); const tx = Math.round(fx), ty = Math.round(fy); dots.push([tx + 1, up > .3 ? ty + 1 : ty, 'g']); if (up <= .3) dots.push([tx + 2, ty, 'g']);
    };
    leg(11, ph + .5, 'g'); leg(9, ph, 'k');
    BODY.forEach((row, y) => [...row].forEach((ch, x) => { if (ch !== ' ') dots.push([x + (y < 10 ? nod : 0), y + bob, ch]); }));
    const seen = one.seen ?? 1, ox = Math.round(one.x / CS), oy = Math.round(edge / CS) - SOLE - 1;
    dots.forEach(([x, y, ch], i) => {
      let px = ox + (one.dir > 0 ? x - 12 : 12 - x), py = oy + y, size = CS - .4;
      if (seen < 1) { const at = SEED[(x * 41 + y * 7 + 300) % 4096] * .5, p = Math.min(1, Math.max(0, (seen - at) / .5)), k = (1 - p) ** 2, a = SEED[(x * 13 + y * 91 + 700) % 4096] * 6.28; if (p <= 0) return; px += Math.round(Math.cos(a) * 11 * k); py += Math.round(Math.sin(a) * 11 * k) - Math.round(k * 5); size *= Math.min(1, p * 1.8); }
      g.fillStyle = ink[ch]; g.fillRect(px * CS, py * CS, size, size);
    });
  }
  function paint() {
    const dpr = Math.min(2, devicePixelRatio || 1); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, W, H); if (!one) return;
    if (one.kind === 'crane') { const s = place(); if (s) crane(s.edge); } else ZOO.sprite(g, one.cr, CS, one.dark, W, H);
  }
  function fit() {
    const s = place(); if (!s) return; const dpr = Math.min(2, devicePixelRatio || 1), w = cv.clientWidth, h = Math.ceil(s.edge + 24);
    if (w !== W || h !== H || !cv.width) { W = w; H = h; cv.style.height = `${h}px`; cv.width = w * dpr; cv.height = h * dpr; }
  }
  const coming = () => KINDS.filter((k) => pets().includes(k));
  const next = () => { const c = coming(), other = c.filter((k) => k !== before); return (other.length ? other : c)[Math.floor(Math.random() * (other.length || c.length))]; };
  function step(dt) { if (!one || !cv?.isConnected) return; const had = one; fit(); move(dt); if (!one) { nextAt = performance.now() + span(9000, 17000); if (had.scared) nextAt += 4000; } paint(); }
  function tick(now) {
    raf = 0; if (!cv?.isConnected || document.hidden) return; const dt = Math.min(.08, (now - last) / 1000); last = now; acc += dt;
    if (one) { if (acc >= (one.state === 'sit' ? .07 : .03)) { step(acc); acc = 0; } }
    /* nobody watches, nobody flies: a guest sets out only while the person is here */
    else { acc = 0; if (now >= nextAt && now - alive < 45000 && !UI.dlg.length && !UI.palette && coming().length) call(next()); }
    if (one) run(); else setTimeout(run, 400);
  }
  function run() { if (!raf && cv?.isConnected && !document.hidden) { if (!one) last = performance.now(); raf = requestAnimationFrame(tick); } }
  function call(kind) { if (!cv?.isConnected || calm()) return; fit(); last = performance.now(); one = null; arrive(kind); run(); }
  /** After every redraw: is the start page on screen, and are the settings the same? */
  function sync() {
    const n = $('#sheet canvas.guests'), now = `${root.dataset.theme}:${pets().join()}:${calm()}`; if (n === cv && now === look) return;
    if (n !== cv) { cv = n; W = H = 0; one = null; g = cv?.getContext('2d'); nextAt = Math.max(nextAt, performance.now() + 2200); }
    look = now; if (!cv) return; if (one && (calm() || !pets().includes(one.kind))) one = null; if (one) one.dark = isDark();
    after(() => { if (!cv?.isConnected) return; fit(); const kind = coming().find((k) => SPAN[k] && k !== 'dragonfly'), s = calm() && kind && place(); paint();
      if (s) { one = { kind, dark: isDark() }; ZOO.sprite(g, { k: kind, vi: 0, x: s.x + 140, y: s.edge - SPAN[kind] * CS * .24, size: SPAN[kind], ph: .45, th: 0, vx: 1 }, CS, isDark(), W, H); one = null; } else run(); });
  }
  addEventListener('pointermove', (e) => { const first = mouse.x === -999; mouse = { x: e.clientX, y: e.clientY, dx: first ? 0 : e.clientX - mouse.x, dy: first ? 0 : e.clientY - mouse.y, at: performance.now() }; alive = mouse.at;
    if (one && cv?.isConnected) { const s = place(); if (s && close(s)) scare(); mouse.dx = mouse.dy = 0; } }, { passive: true });
  addEventListener('keydown', () => { alive = performance.now(); }); addEventListener('resize', () => { if (cv?.isConnected) { fit(); paint(); } }); document.addEventListener('visibilitychange', run);
  /** What the character looks at: the guest, when the cursor has been still for a moment. */
  const gaze = () => { if (!one || !cv?.isConnected || performance.now() - mouse.at < 900) return null; const b = cv.getBoundingClientRect(), s = one.kind === 'crane' ? { x: one.x, y: H - 90 } : one.cr; return { x: b.left + s.x, y: b.top + s.y }; };
  return { sync, call, gaze, step, coming, now: () => one };
})();
const petsWere = petsAwake;
petsAwake = function () { petsWere(); GUESTS.sync(); }; // eslint-disable-line no-func-assign
