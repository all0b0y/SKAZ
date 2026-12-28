/* Characters. One closed curve of 64 radii and two eyes, drawn as flat SVG: a look (shape, colour, eyes) and a mood.
   The idea of morphing a radial profile comes from jeremy-prt/bloub (MIT); the code, shapes and moods here are SKAZ's own.
   A node `<span data-face="id" data-px="n">` is all a page writes; what it shows is asked from lookOf(id) and moodOf(id). */
const FACES = (() => {
  const TAU = Math.PI * 2, NA = 64, UP = -Math.PI / 2;
  const ang = Array.from({ length: NA }, (_, i) => (i / NA) * TAU);
  const dist = (a, b) => Math.abs(((a - b + Math.PI * 3) % TAU) - Math.PI);
  const softmin = (a, b, k = 9) => (a ** -k + b ** -k) ** (-1 / k);
  const SHAPES = {
    round: ['Round', () => 1],
    pebble: ['Pebble', (a) => 1 / Math.hypot(Math.cos(a) / 1.17, Math.sin(a) / .9) + .035 * Math.sin(a * 3 + .6)],
    square: ['Square', (a) => (Math.abs(Math.cos(a)) ** 4.4 + Math.abs(Math.sin(a)) ** 4.4) ** (-1 / 4.4)],
    drop: ['Drop', (a) => .95 + .42 * Math.exp(-((dist(a, UP) / .4) ** 2)) + .05 * Math.sin(a)],
    hill: ['Hill', (a) => softmin(1.12, Math.sin(a) > .01 ? .74 / Math.sin(a) : 60)],
    clover: ['Clover', (a) => 1 + .15 * Math.cos(4 * a)],
    flower: ['Flower', (a) => 1 + .075 * Math.cos(7 * (a - UP))],
    star: ['Star', (a) => 1 + .14 * Math.cos(5 * (a - UP))],
  };
  const PROFILE = Object.fromEntries(Object.entries(SHAPES).map(([id, [, fn]]) => { const r = ang.map(fn), area = Math.sqrt(r.reduce((s, v) => s + v * v, 0) / NA); return [id, r.map((v) => v / area)]; }));
  // [light theme, dark theme]
  const COLOURS = { ink: ['Ink', '#2b2926', '#e9e7e1'], clay: ['Clay', '#bd5f3e', '#d98261'], petrol: ['Petrol', '#1f757b', '#4fa5aa'], plum: ['Plum', '#84487f', '#b27bad'],
    moss: ['Moss', '#5d7a3c', '#8fae6b'], ochre: ['Ochre', '#b98420', '#d8a94c'], slate: ['Slate', '#566884', '#8b9dba'], rose: ['Rose', '#bd5471', '#d9819a'] };
  const EYES = { dot: ['Dots', 10.5, 10.5, 31], tall: ['Tall', 8.5, 16, 28], wide: ['Wide', 13.5, 9, 34], big: ['Big', 16, 17, 33], near: ['Close', 9.5, 13, 19] };
  const rgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
  const lum = ([r, g, b]) => (r * .299 + g * .587 + b * .114) / 255;
  const NS = 'http://www.w3.org/2000/svg';
  const el = (n, p, a = {}) => { const x = document.createElementNS(NS, n); for (const k in a) x.setAttribute(k, a[k]); p.append(x); return x; };

  let host = { look: () => ({ shape: 'round', colour: 'ink', eyes: 'dot' }), mood: () => 'idle', from: () => null, calm: () => false, dark: () => false, gaze: () => null };
  const live = new Map(), mouse = { x: innerWidth / 2, y: innerHeight / 2 };
  addEventListener('pointermove', (e) => { mouse.x = e.clientX; mouse.y = e.clientY; }, { passive: true });

  /* SKAZ's own cells. A character gathers from them, throws some off when papers arrive, and trails them while it searches: the same squares as the wordmark. */
  const CELL = 12, snap = (v) => Math.round(v / CELL) * CELL, sq = (x, y, s) => (s > .6 ? `M${(x - s / 2).toFixed(1)} ${(y - s / 2).toFixed(1)}h${s.toFixed(1)}v${s.toFixed(1)}h${(-s).toFixed(1)}z` : '');
  const chance = (n) => { const s = Math.sin(n * 127.1 + 11.7) * 43758.5453; return s - Math.floor(s); };
  const radius = (r, a) => { const k = (((a / TAU) % 1) + 1) % 1 * NA, i = Math.floor(k); return r[i % NA] + (r[(i + 1) % NA] - r[i % NA]) * (k - i); };
  function scatter(f, kind) {
    if (host.calm() || f.px < 34 || f.ghost) return;
    const cells = []; let n = 0;
    if (kind === 'in') { for (let y = -132; y <= 132; y += CELL) for (let x = -132; x <= 132; x += CELL) if (Math.hypot(x, y) <= 96 * radius(f.r, Math.atan2(y, x))) { const a = Math.atan2(y, x) + (chance(++n) - .5) * 1.6, d = 50 + chance(n + 400) * 96; cells.push([x, y, Math.cos(a) * d, Math.sin(a) * d, chance(n + 900) * .34]); } }
    else for (let i = 0; i < 34; i++) { const a = chance(i + 3) * TAU, R = 92 * radius(f.r, a), v = 70 + chance(i + 50) * 120; cells.push([Math.cos(a) * R, Math.sin(a) * R, Math.cos(a) * v, Math.sin(a) * v - 70, 7 + chance(i + 90) * 7]); }
    f.fx = { kind, at: performance.now(), cells };
  }
  function dust(f, now, colour) {
    if (!f.fx) return;
    const T = (now - f.fx.at) / 1000; let d = '', alpha = 1;
    if (f.fx.kind === 'in') {
      for (const [x, y, dx, dy, wait] of f.fx.cells) { const p = Math.min(1, Math.max(0, (T - wait) / .46)), k = (1 - p) ** 3; if (p > 0) d += sq(snap(x + dx * k), snap(y + dy * k), 10 * Math.min(1, p * 2)); }
      const seen = Math.min(1, Math.max(0, (T - .72) / .2)); f.body.setAttribute('opacity', seen.toFixed(2)); alpha = 1 - Math.max(0, (T - .86) / .12);
      if (T > 1) { f.fx = null; d = ''; f.body.removeAttribute('opacity'); f.e.open = 0; }
    } else { for (const [x, y, vx, vy, s] of f.fx.cells) d += sq(snap(x + vx * T), snap(y + vy * T + 150 * T * T), s * (1 - T / .95)); if (T > .95) { f.fx = null; d = ''; } }
    f.dust.setAttribute('d', d); f.dust.setAttribute('fill', colour); f.dust.setAttribute('opacity', Math.max(0, alpha).toFixed(2));
  }
  /** The shadow on the ground, thinned out to the sides like the rest of SKAZ's dither. */
  const ground = (half) => { let d = ''; for (let row = 0; row < 2; row++) for (let x = -96; x <= 96; x += CELL) { const far = Math.abs(x) / half; if (far < 1 && chance(x * 3 + row * 71 + 5) > far * far * 1.05 + row * .28) d += sq(x, 122 + row * CELL, 10); } return d; };

  function mount(node) {
    const id = node.dataset.face, px = +node.dataset.px || 24, ghost = id.startsWith('ghost:');
    node.replaceChildren();
    const svg = el('svg', node, { viewBox: px < 34 ? '-120 -120 240 240' : '-150 -150 300 300', width: px, height: px, 'aria-hidden': 'true' });
    const shade = px >= 80 ? el('path', svg, { class: 'fc-shade' }) : null, trail = el('path', svg);
    const body = el('g', svg), skin = el('path', body, {}), eyes = [el('path', body, {}), el('path', body, {})];
    const from = host.from(id), look = from || host.look(id);
    const f = { node, id, px, ghost, svg, shade, trail, dust: el('path', svg), fx: null, lively: node.dataset.live !== undefined, body, skin, eyes, r: Float32Array.from(PROFILE[look.shape]), col: rgb(COLOURS[look.colour][host.dark() ? 2 : 1]),
      e: { rx: EYES[look.eyes][1], ry: EYES[look.eyes][2], gap: EYES[look.eyes][3], x: 0, y: 0, open: 1, lift: 0 }, p: { x: 0, y: 0, tilt: 0, sx: 1, sy: 1, orb: 0 }, mood: '', since: 0, seed: [...id].reduce((s, c) => s + c.charCodeAt(0), 0), at: 0, key: '' };
    live.set(node, f); if (from || node.dataset.born !== undefined) scatter(f, 'in'); return f;
  }
  /** The pose of a mood at time t (seconds since it began). Numbers are in the 300-unit box. */
  function pose(m, t, f, still) {
    const T = still ? 0 : t, P = { x: 0, y: 0, tilt: 0, sx: 1, sy: 1, orb: 0, wob: .012, lobes: 3, speed: 1.1, turn: 0, gx: 0, gy: 0, open: 1, happy: 0, lift: 0 };
    const breath = Math.sin(T * 1.7) * .014; P.sy += breath; P.sx -= breath * .7;
    if (m === 'listen') { P.tilt = 5; P.gy = 13; P.y = 4; P.sx += .02; }
    else if (m === 'think') { P.wob = .036; P.speed = 3.1; P.gx = Math.sin(T * 1.3) * 12; P.gy = -15; P.tilt = Math.sin(T * 1.3) * 4; }
    else if (m === 'search') { P.wob = .035; P.speed = 4.2; P.lobes = 4; P.gx = Math.sin(T * 2.6) * 19; P.gy = Math.sin(T * 1.3) * 5; P.tilt = Math.sin(T * 2.6) * 6; P.orb = 1; }
    else if (m === 'happy') { const q = T % 3.4, hop = q < 1.1 ? Math.abs(Math.sin((q / 1.1) * TAU)) * (1 - q / 1.4) : 0; P.y = -hop * 26; P.sy += hop * .07 - (q < 1.1 && hop < .15 ? .06 : 0); P.happy = 1; }
    else if (m === 'sleep') { P.sy = .9 + Math.sin(T * .9) * .018; P.sx = 1.06; P.y = 10; P.open = .05; P.gy = 12; P.wob = .006; }
    else if (m === 'ask') { P.tilt = 11 + Math.sin(T * 1.6) * 2; P.lift = 9; P.gy = -4; }
    else if (m === 'lost') { P.sy = .95; P.y = 6; P.open = .45; P.gx = Math.sin(T * .8) * 9; P.gy = 9; P.wob = .008; }
    else if (m === 'pack') { const q = Math.sin(T * 5.2) * .5 + .5; P.sy = .9 - q * .24; P.sx = 1.02 + q * .16; P.y = 6 + q * 20; P.open = .3; P.wob = .02; P.speed = 5; }
    else if (!still && f.px < 40) { const g = (t * .16 + f.seed * .13) % 1; P.gx = g > .56 && g < .7 ? 17 : g > .7 && g < .82 ? -17 : 0; }
    else if (!still && f.px >= 40) {
      const b = f.svg.getBoundingClientRect(), to = (f.px >= 100 && host.gaze()) || mouse, dx = to.x - b.left - b.width / 2, dy = to.y - b.top - b.height / 2, d = Math.hypot(dx, dy) || 1, k = Math.min(1, d / 220);
      P.gx = (dx / d) * 17 * k; P.gy = (dy / d) * 12 * k; P.x = (dx / d) * 4 * k;
    }
    if (!still && m !== 'sleep' && m !== 'happy') { const b = (t + f.seed * .37) % 4.3; if (b < .15) P.open *= .08; }
    return P;
  }
  function paint(f, now, dt, still) {
    const look = host.look(f.id), mood = f.node.dataset.mood || host.mood(f.id), dark = host.dark();
    if (mood !== f.mood) { if (mood === 'happy' && f.mood) scatter(f, 'burst'); f.mood = mood; f.since = now; }
    const key = [look.shape, look.colour, look.eyes, mood, dark].join(), small = f.px < 30, moving = mood === 'search' || mood === 'think' || mood === 'pack' || (mood === 'happy' && !small) || (f.lively && !still);
    if ((still || small) && !moving && f.key === key && now - f.at > 900 && !f.fx) return;
    if (small && now - f.at < 70 && f.key === key) return;
    if (f.key !== key) f.at = now;
    f.key = key;
    const P = pose(mood, now / 1000 - f.since / 1000, f, still || (small && !moving)), k = still ? 1 : 1 - Math.exp(-dt * 8), slow = still ? 1 : 1 - Math.exp(-dt * 4.2);
    const to = PROFILE[look.shape], col = rgb(COLOURS[look.colour][dark ? 2 : 1]), E = EYES[look.eyes], t = still ? 0 : now / 1000;
    for (let i = 0; i < NA; i++) f.r[i] += (to[i] - f.r[i]) * slow;
    for (let i = 0; i < 3; i++) f.col[i] += (col[i] - f.col[i]) * slow;
    for (const [n, v] of [['x', P.x], ['y', P.y], ['tilt', P.tilt], ['sx', P.sx], ['sy', P.sy], ['orb', P.orb]]) f.p[n] += (v - f.p[n]) * (n === 'y' && mood === 'happy' ? 1 : k);
    for (const [n, v] of [['rx', E[1]], ['ry', E[2]], ['gap', E[3]], ['x', P.gx], ['y', P.gy], ['lift', P.lift]]) f.e[n] += (v - f.e[n]) * k;
    f.e.open += (P.open - f.e.open) * (still ? 1 : 1 - Math.exp(-dt * 26));
    const R = 98, pts = ang.map((a, i) => { const r = R * f.r[i] * (1 + P.wob * Math.sin(P.lobes * a + t * P.speed + f.seed)); return [Math.cos(a) * r, Math.sin(a) * r]; });
    let d = '';
    for (let i = 0; i < NA; i++) { const p = pts[i], q = pts[(i + 1) % NA], mx = ((p[0] + q[0]) / 2).toFixed(1), my = ((p[1] + q[1]) / 2).toFixed(1); d += i ? `Q${p[0].toFixed(1)} ${p[1].toFixed(1)} ${mx} ${my}` : `M${mx} ${my}`; }
    const first = pts[0], second = pts[1]; d += `Q${first[0].toFixed(1)} ${first[1].toFixed(1)} ${((first[0] + second[0]) / 2).toFixed(1)} ${((first[1] + second[1]) / 2).toFixed(1)}Z`;
    const paintCol = `rgb(${f.col.map(Math.round).join()})`;
    f.skin.setAttribute('d', d);
    if (f.ghost) { f.skin.setAttribute('fill', paintCol); f.skin.setAttribute('fill-opacity', '.1'); f.skin.setAttribute('stroke', paintCol); f.skin.setAttribute('stroke-width', f.px < 40 ? 15 : 9); f.skin.setAttribute('stroke-dasharray', f.px < 40 ? '34 22' : '22 15'); }
    else f.skin.setAttribute('fill', paintCol);
    f.body.setAttribute('transform', `translate(${f.p.x.toFixed(2)} ${f.p.y.toFixed(2)}) rotate(${f.p.tilt.toFixed(2)}) scale(${f.p.sx.toFixed(3)} ${f.p.sy.toFixed(3)})`);
    const eyeCol = f.ghost ? paintCol : lum(f.col) > .62 ? '#1c1c1a' : '#fffefb', big = f.px < 30 ? 1.35 : 1;
    f.eyes.forEach((n, i) => {
      const s = i ? 1 : -1, x = s * f.e.gap * (f.px < 30 ? 1.12 : 1) + f.e.x, y = -10 + f.e.y - (i ? f.e.lift : 0), rx = f.e.rx * big, ry = Math.max(2.6, f.e.ry * big * f.e.open);
      if (P.happy) { n.setAttribute('d', `M${x - rx * 1.15} ${y + 5}Q${x} ${y - 15} ${x + rx * 1.15} ${y + 5}`); n.setAttribute('fill', 'none'); n.setAttribute('stroke', eyeCol); n.setAttribute('stroke-width', 7.5 * big); n.setAttribute('stroke-linecap', 'round'); }
      else { n.setAttribute('d', `M${x - rx} ${y}A${rx} ${ry} 0 1 0 ${x + rx} ${y}A${rx} ${ry} 0 1 0 ${x - rx} ${y}Z`); n.setAttribute('fill', eyeCol); n.setAttribute('stroke', 'none'); }
    });
    let tail = ''; if (f.p.orb > .03) for (let i = 0, n = small ? 4 : 13; i < n; i++) { const a = t * 2.6 - i * (small ? .36 : .17), s = (small ? 26 - i * 5 : 15 - i) * f.p.orb; tail += sq(snap(Math.cos(a) * (small ? 116 : 134)), snap(Math.sin(a) * (small ? 104 : 116)), s); }
    f.trail.setAttribute('d', tail); f.trail.setAttribute('fill', paintCol);
    f.shade?.setAttribute('d', ground(84 + f.p.y * .9)); dust(f, now, paintCol);
  }
  let last = 0, scan = 0;
  function frame(now) {
    const dt = Math.min(.05, (now - last) / 1000 || .016); last = now;
    if (now - scan > 90) { scan = now; for (const n of live.keys()) if (!n.isConnected) live.delete(n); for (const n of document.querySelectorAll('[data-face]')) if (!live.has(n)) mount(n); }
    if (!document.hidden) for (const f of live.values()) paint(f, now, dt, host.calm());
    requestAnimationFrame(frame);
  }
  /** A look as a still picture, for the pickers. */
  function still({ shape, colour, eyes }, px) {
    const r = PROFILE[shape], pts = ang.map((x, i) => `${(Math.cos(x) * 98 * r[i]).toFixed(1)} ${(Math.sin(x) * 98 * r[i]).toFixed(1)}`), c = COLOURS[colour][host.dark() ? 2 : 1], E = EYES[eyes], eye = lum(rgb(c)) > .62 ? '#1c1c1a' : '#fffefb';
    return `<svg viewBox="-122 -122 244 244" width="${px}" height="${px}" aria-hidden="true"><path d="M${pts.join('L')}Z" fill="${c}" stroke="${c}" stroke-width="4" stroke-linejoin="round"/>${[-1, 1].map((s) => `<ellipse cx="${s * E[3]}" cy="-10" rx="${E[1]}" ry="${E[2]}" fill="${eye}"/>`).join('')}</svg>`;
  }
  const tint = (colour) => COLOURS[colour][host.dark() ? 2 : 1];
  return { still, tint, start: (h) => { host = { ...host, ...h }; requestAnimationFrame(frame); }, SHAPES, COLOURS, EYES };
})();
/** A character on the page. `place` keeps two pictures of one character apart. `more`: data-live blinks even when small, data-born gathers from cells. */
const face = (id, px, place = '', mood = '', more = '') => `<span class="fc" data-keep data-k="fc-${place}-${id}-${px}" data-face="${id}" data-px="${px}"${mood ? ` data-mood="${mood}"` : ''}${more ? ` ${more}` : ''} aria-hidden="true"></span>`;
