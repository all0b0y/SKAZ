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

  /* fur: the outline itself grows tufts, in the colour of the skin; it moves with the body and stays flat */
  const hash = (n) => { const s = Math.sin(n * 127.1 + 11.7) * 43758.5453; return s - Math.floor(s); };
  const radius = (r, a) => { const k = (((a / TAU) % 1) + 1) % 1 * NA, i = Math.floor(k); return r[i % NA] + (r[(i + 1) % NA] - r[i % NA]) * (k - i); };
  const n1 = (v) => v.toFixed(1);
  function tufts(r, { len, n }, t, dx, dy, seed, small) {
    const N = small ? Math.round(n * .55) : n, L0 = small ? len * 1.2 : len, w = (TAU / N) * 1.05; let d = '';
    for (let i = 0; i < N; i++) {
      const a = (i / N) * TAU + (hash(i + seed) - .5) * w * .7, R = 98 * radius(r, a), L = L0 * (.65 + .7 * hash(i * 3 + seed)), sway = Math.sin(t * 1.7 + i * .8) * L * .1;
      const tx = Math.cos(a) * (R + L) - dx * L * .05 + sway - Math.sin(a) * L * .2, ty = Math.sin(a) * (R + L) - dy * L * .05 + L * .28 + Math.cos(a) * L * .2, b = R * .93;
      const x0 = Math.cos(a - w) * b, y0 = Math.sin(a - w) * b, x1 = Math.cos(a + w) * b, y1 = Math.sin(a + w) * b, mx = Math.cos(a) * (R + L * .45), my = Math.sin(a) * (R + L * .45);
      d += `M${n1(x0)} ${n1(y0)}Q${n1((x0 + mx) / 2 + Math.cos(a) * 4)} ${n1((y0 + my) / 2 + Math.sin(a) * 4)} ${n1(tx)} ${n1(ty)}Q${n1(mx)} ${n1(my)} ${n1(x1)} ${n1(y1)}Z`;
    }
    return d;
  }
  /* where things sit: the outline decides, so a hat fits a drop as well as a square */
  const SLOTS = ['neck', 'glasses', 'hat'];
  const wearing = (look, slot) => { const o = OUTFIT[slot][look[slot]]; return o?.[1] ? { d: o[1], ...o[2] } : null; };
  const furOf = (look) => OUTFIT.coat[look.coat]?.[1];
  function seat(slot, o, r, gaze, fur) {
    const pad = fur ? fur.len * .4 : 0; let x = 0, y, k = 1;
    if (slot === 'glasses') { x = gaze[0] * .8; y = -10 + gaze[1] * .8; }
    else if (slot === 'neck') { y = 98 * radius(r, -UP) * .74 - (o.up || 0); }
    else if (o.wide) { k = (radius(r, .15) + radius(r, Math.PI - .15)) / 2 + pad / 98; y = -98 * radius(r, UP) - pad + 10; }
    else { const q = .46; y = -98 * (radius(r, UP - q) + radius(r, UP + q)) / 2 * Math.cos(q) - pad + o.sink; x = o.x || 0; }
    return `translate(${n1(x)} ${n1(y)}) rotate(${o.tilt || 0}) scale(${k.toFixed(3)})`;
  }
  /** A scarf is a band across the lower part of the body, cut by the outline itself. */
  const band = (r) => { const q = .56, R = 98 * 1.01, l = Math.PI - q, a = [Math.cos(q) * R * radius(r, q), Math.sin(q) * R * radius(r, q)], b = [Math.cos(l) * R * radius(r, l), Math.sin(l) * R * radius(r, l)], y = 98 * radius(r, -UP); return `<path class="scarf" d="M${n1(b[0])} ${n1(b[1])}Q0 ${n1(y * 1.02)} ${n1(a[0])} ${n1(a[1])}"/>`; };
  /* two tones for the things, made from the character's own colour: darker on a light skin, lighter on a dark one */
  const mix = (c, to, k) => c.map((v, i) => Math.round(v + (to[i] - v) * k)), css = (c) => `rgb(${c.join()})`;
  const tones = (c) => (lum(c) < .3 ? [mix(c, [255, 253, 246], .3), mix(c, [255, 253, 246], .5)] : [mix(c, [22, 20, 18], .4), mix(c, [255, 253, 246], .45)]);
  const vars = (c, eye) => { const [a, b] = tones(c); return `--wa:${css(a)};--wb:${css(b)};--ws:${css(c.map(Math.round))};--wl:${eye}`; };
  let host = { look: () => ({ shape: 'round', colour: 'ink', eyes: 'dot' }), mood: () => 'idle', from: () => null, calm: () => false, dark: () => false };
  const live = new Map(), mouse = { x: innerWidth / 2, y: innerHeight / 2 };
  addEventListener('pointermove', (e) => { mouse.x = e.clientX; mouse.y = e.clientY; }, { passive: true });

  function mount(node) {
    const id = node.dataset.face, px = +node.dataset.px || 24, ghost = id.startsWith('ghost:');
    node.replaceChildren();
    const svg = el('svg', node, { viewBox: px < 34 ? '-120 -120 240 240' : '-150 -150 300 300', width: px, height: px, 'aria-hidden': 'true' });
    const shade = px >= 80 ? el('ellipse', svg, { cx: 0, cy: 128, rx: 74, ry: 8, class: 'fc-shade' }) : null;
    const orbit = el('g', svg), dots = [0, 1, 2].map(() => el('circle', orbit, { r: 0 }));
    const body = el('g', svg), fluff = el('path', body, {}), skin = el('path', body, {}), wear = { neck: el('g', body), glasses: el('g', body) }, eyes = [el('path', body, {}), el('path', body, {})]; wear.hat = el('g', body); body.setAttribute('class', 'fc-w');
    const from = host.from(id), look = from || host.look(id);
    const f = { node, id, px, ghost, svg, shade, dots, body, fluff, wear, worn: '', skin, eyes, r: Float32Array.from(PROFILE[look.shape]), col: rgb(COLOURS[look.colour][host.dark() ? 2 : 1]),
      e: { rx: EYES[look.eyes][1], ry: EYES[look.eyes][2], gap: EYES[look.eyes][3], x: 0, y: 0, open: 1, lift: 0 }, p: { x: 0, y: 0, tilt: 0, sx: 1, sy: 1, orb: 0 }, mood: '', since: 0, seed: [...id].reduce((s, c) => s + c.charCodeAt(0), 0), at: 0, key: '' };
    live.set(node, f); return f;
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
    else if (!still && f.px >= 40) {
      const b = f.svg.getBoundingClientRect(), dx = mouse.x - b.left - b.width / 2, dy = mouse.y - b.top - b.height / 2, d = Math.hypot(dx, dy) || 1, k = Math.min(1, d / 220);
      P.gx = (dx / d) * 17 * k; P.gy = (dy / d) * 12 * k; P.x = (dx / d) * 4 * k;
    }
    if (!still && m !== 'sleep' && m !== 'happy') { const b = (t + f.seed * .37) % 4.3; if (b < .15) P.open *= .08; }
    return P;
  }
  function paint(f, now, dt, still) {
    const look = host.look(f.id), mood = f.node.dataset.mood || host.mood(f.id), dark = host.dark();
    if (mood !== f.mood) { f.mood = mood; f.since = now; }
    const worn = [look.hat, look.glasses, look.neck, look.coat].join(), key = [look.shape, look.colour, look.eyes, worn, mood, dark].join(), small = f.px < 30, moving = mood === 'search' || mood === 'think' || (mood === 'happy' && !small);
    if ((still || small) && !moving && f.key === key && now - f.at > 900) return;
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
    const fur = furOf(look), lit = lum(f.col) > .62 ? '#1c1c1a' : '#fffefb';
    f.fluff.setAttribute('d', fur ? tufts(f.r, fur, t, f.p.x + f.e.x * .3, f.p.y * .4, f.seed, small) : ''); f.fluff.setAttribute('fill', paintCol); f.fluff.setAttribute('fill-opacity', f.ghost ? '.25' : '1');
    if (f.worn !== worn) { f.worn = worn; for (const s of SLOTS) { const o = wearing(look, s); f.wear[s].innerHTML = o ? (o.band ? '<g class="bd"></g>' : '') + o.d : ''; } }
    f.body.setAttribute('style', vars(f.col, lit));
    for (const s of SLOTS) { const o = wearing(look, s); if (!o) continue; f.wear[s].setAttribute('transform', seat(s, o, f.r, [f.e.x, f.e.y], fur)); f.wear[s].setAttribute('opacity', f.ghost ? '.4' : '1');
      if (o.band) { const g = f.wear[s].firstChild, y = 98 * radius(f.r, -UP) * .74; g.innerHTML = band(f.r); g.setAttribute('transform', `translate(0 ${n1(-y)})`); } }
    f.body.setAttribute('transform', `translate(${f.p.x.toFixed(2)} ${f.p.y.toFixed(2)}) rotate(${f.p.tilt.toFixed(2)}) scale(${f.p.sx.toFixed(3)} ${f.p.sy.toFixed(3)})`);
    const eyeCol = f.ghost || wearing(look, 'glasses')?.inverse ? paintCol : lit, big = f.px < 30 ? 1.35 : 1;
    f.eyes.forEach((n, i) => {
      const s = i ? 1 : -1, x = s * f.e.gap * (f.px < 30 ? 1.12 : 1) + f.e.x, y = -10 + f.e.y - (i ? f.e.lift : 0), rx = f.e.rx * big, ry = Math.max(2.6, f.e.ry * big * f.e.open);
      if (P.happy) { n.setAttribute('d', `M${x - rx * 1.15} ${y + 5}Q${x} ${y - 15} ${x + rx * 1.15} ${y + 5}`); n.setAttribute('fill', 'none'); n.setAttribute('stroke', eyeCol); n.setAttribute('stroke-width', 7.5 * big); n.setAttribute('stroke-linecap', 'round'); }
      else { n.setAttribute('d', `M${x - rx} ${y}A${rx} ${ry} 0 1 0 ${x + rx} ${y}A${rx} ${ry} 0 1 0 ${x - rx} ${y}Z`); n.setAttribute('fill', eyeCol); n.setAttribute('stroke', 'none'); }
    });
    f.dots.forEach((c, i) => { const a = t * 2.4 + (i * TAU) / 3; c.setAttribute('cx', (Math.cos(a) * 132).toFixed(1)); c.setAttribute('cy', (Math.sin(a) * 132 * .82).toFixed(1)); c.setAttribute('r', (f.p.orb * (f.px < 30 ? 13 : 8 - i * 1.6)).toFixed(1)); c.setAttribute('fill', paintCol); });
    f.shade?.setAttribute('rx', (74 + f.p.y * .9).toFixed(1));
  }
  let last = 0, scan = 0;
  function frame(now) {
    const dt = Math.min(.05, (now - last) / 1000 || .016); last = now;
    if (now - scan > 90) { scan = now; for (const n of live.keys()) if (!n.isConnected) live.delete(n); for (const n of document.querySelectorAll('[data-face]')) if (!live.has(n)) mount(n); }
    if (!document.hidden) for (const f of live.values()) paint(f, now, dt, host.calm());
    requestAnimationFrame(frame);
  }
  /** A look as a still picture, for the pickers. */
  function still(look, px) {
    const { shape, colour, eyes } = look, r = PROFILE[shape], pts = ang.map((x, i) => `${(Math.cos(x) * 98 * r[i]).toFixed(1)} ${(Math.sin(x) * 98 * r[i]).toFixed(1)}`), c = COLOURS[colour][host.dark() ? 2 : 1], E = EYES[eyes], lit = lum(rgb(c)) > .62 ? '#1c1c1a' : '#fffefb', fur = furOf(look), dressed = SLOTS.some((s) => wearing(look, s)) || fur;
    const put = (s) => { const o = wearing(look, s); return o ? `<g transform="${seat(s, o, r, [0, 0], fur)}">${o.band ? `<g transform="translate(0 ${n1(-98 * radius(r, -UP) * .74)})">${band(r)}</g>` : ''}${o.d}</g>` : ''; };
    return `<svg viewBox="${dressed ? '-138 -168 276 276' : '-122 -122 244 244'}" width="${px}" height="${px}" aria-hidden="true"><g class="fc-w" style="${vars(rgb(c), lit)}">${fur ? `<path d="${tufts(r, fur, 0, 0, 0, 3, false)}" fill="${c}"/>` : ''}<path d="M${pts.join('L')}Z" fill="${c}" stroke="${c}" stroke-width="4" stroke-linejoin="round"/>${put('neck')}${put('glasses')}${[-1, 1].map((s) => `<ellipse cx="${s * E[3]}" cy="-10" rx="${E[1]}" ry="${E[2]}" fill="${wearing(look, 'glasses')?.inverse ? c : lit}"/>`).join('')}${put('hat')}</g></svg>`;
  }
  const tint = (colour) => COLOURS[colour][host.dark() ? 2 : 1];
  return { still, tint, start: (h) => { host = { ...host, ...h }; requestAnimationFrame(frame); }, SHAPES, COLOURS, EYES };
})();
/** A character on the page. `place` keeps two pictures of one character apart. */
const face = (id, px, place = '', mood = '') => `<span class="fc" data-keep data-k="fc-${place}-${id}-${px}" data-face="${id}" data-px="${px}"${mood ? ` data-mood="${mood}"` : ''} aria-hidden="true"></span>`;
