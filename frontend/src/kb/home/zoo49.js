/* r049 «Бумага», round 7 · the ASCII creatures, drawn large first and laid onto the grid at any size.
   Each species is a vector drawing — Path2D shapes with gradients in two or three hues, dark margins, veins, eyespots,
   spots — rendered once per wing-beat frame into a 128 px master. Every frame the 12 px grid asks the master what lies
   under each cell: solid parts become tinted cells with a small character inside, thin parts (antennae, legs,
   tentacles, a beak) become characters that follow the line. One drawing serves every size, 7 to 19 cells across.
   Interactions: a click on an animal breaks it into its cells, which fly apart and gather back (Motion Primitives /
   Fancy Components style); a click on empty paper sends a ripple through the grid (Aceternity «Background Ripple»);
   the cursor leaves a fading trail of cells (Fancy Components «Pixel Trail»); hold the cursor still and a butterfly
   lands next to it. Settings → Appearance → Animals or «Animals» in the corner choose species, size and how many. */
import * as H from './home48.js';
import { $, $$ } from './home48.js';
const TAU = Math.PI * 2;
const M = 128, FR = 8;
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);

/* span: size against a butterfly; flap: wing beats a second; weight: share of the sheet */
const SPECIES = {
  butterfly: { label: 'Butterflies', span: 1, speed: 34, flap: 2.4, vert: 0.7, weight: 3, perch: true, reach: 0.72 },
  moth: { label: 'Moths', span: 0.9, speed: 26, flap: 3, vert: 0.6, weight: 1, perch: true, reach: 0.72 },
  jelly: { label: 'Jellyfish', span: 1.15, speed: 12, flap: 0.55, vert: 1, weight: 1.3, reach: 0.74 },
  dragonfly: { label: 'Dragonflies', span: 1.35, speed: 60, flap: 7, vert: 0.4, weight: 1.3, turn: true, reach: 0.72 },
  koi: { label: 'Koi', span: 1.3, speed: 30, flap: 0.8, vert: 0.35, weight: 1.3, turn: true, reach: 0.72 },
  crane: { label: 'Cranes', span: 1.6, speed: 40, flap: 0.9, vert: 0.2, weight: 0.9, turn: true, reach: 0.74 },
};
const ORDER = Object.keys(SPECIES);
/* r050: the SKAZ wordmark, drawn like a wing and laid onto the same grid. Not a choosable species. */
SPECIES.word = { label: 'SKAZ', span: 3.6, speed: 0, flap: 0.22, vert: 0, weight: 0, reach: 0.52 };
const GLOW = { butterfly: 'rgba(110,150,230,0.2)', moth: 'rgba(190,170,140,0.14)', jelly: 'rgba(200,150,210,0.2)', dragonfly: 'rgba(110,190,180,0.16)', koi: 'rgba(230,200,200,0.12)', crane: 'rgba(230,226,215,0.12)', word: 'rgba(140,160,240,0.16)' };
const SIZES = { s: 9, m: 13, l: 18, xl: 24 };
const COUNTS = { few: 6, some: 11, many: 18 };

/* ================================================================ palettes: muted, two or three hues each, never
   orange or yellow (those belong to notifications). Dark theme lifts the same drawing toward light. */
const PAL = {
  butterfly: [
    { deep: '#22335c', mid: '#3d60a2', light: '#7ea2db', pale: '#c6d9f2', mid2: '#33508e', light2: '#8a9be0', edge: '#18233f', dots: '#e9effa', vein: '#18233f', eye: '#7d8dd8', body: '#1c2234' },
    { deep: '#1d424f', mid: '#2e7286', light: '#78b2bd', pale: '#cde5e6', mid2: '#2a5d70', light2: '#86b9cc', edge: '#142e38', dots: '#eaf4f3', vein: '#142e38', eye: '#5c8db0', body: '#192a2e' },
    { deep: '#383264', mid: '#5c58a2', light: '#a39ddc', pale: '#dbd6f4', mid2: '#4a478e', light2: '#b2a1d9', edge: '#24203f', dots: '#f1eefb', vein: '#24203f', eye: '#8a7bc8', body: '#211e32' },
  ],
  moth: [{ deep: '#4b3f37', mid: '#86735f', light: '#c2ad8f', pale: '#ece2cf', ring: '#3a2f2a', eye: '#9a86c4', edge: '#3a2f28', body: '#5a4b40', fur: '#a08d72' },
    { deep: '#3e4045', mid: '#7a7a7e', light: '#b9b5ad', pale: '#ebe7df', ring: '#2f3035', eye: '#8f8fc8', edge: '#2e2f33', body: '#4c4d52', fur: '#97938a' }],
  jelly: [
    { glow: '#f1d9e7', mid: '#c78fb0', deep: '#8f86c9', edge: '#6e5f9e', inner: '#a6648b', rim: '#78496b', tent: '#9f7598', arm1: '#c387aa', arm2: '#9a8ccf' },
    { glow: '#dfe3f6', mid: '#9aa6d8', deep: '#7c79c0', edge: '#5b5996', inner: '#8f6fae', rim: '#4f4e86', tent: '#8a86b8', arm1: '#a49ad2', arm2: '#c38fb4' },
  ],
  dragonfly: [
    { seg1: '#2d6858', seg2: '#68a289', joint: '#1d3b33', th1: '#3e7e68', th2: '#284f43', eye1: '#86c4d3', eye2: '#2e6c84', wing1: 'rgba(122,176,184,0.62)', wing2: 'rgba(186,214,222,0.5)', vein: '#4b7078', stigma: '#253a3e' },
    { seg1: '#2e4f86', seg2: '#6c8fc9', joint: '#1c2c4c', th1: '#3c64a0', th2: '#283f6c', eye1: '#8fc7c4', eye2: '#2f6f80', wing1: 'rgba(132,166,204,0.62)', wing2: 'rgba(196,212,234,0.5)', vein: '#50668a', stigma: '#26324a' },
  ],
  koi: [
    { white: '#e4dccd', shade: '#9e9483', line: '#6f675b', red1: '#a23f4c', red2: '#c56b76', ink: '#2c2925', fin: 'rgba(206,198,184,0.9)', finLine: '#8f8574', eye: '#2b2a26' },
    { white: '#e2ddd2', shade: '#9b9487', line: '#6c665c', red1: '#873d58', red2: '#b06f88', ink: '#2a2825', fin: 'rgba(204,198,188,0.9)', finLine: '#8b8376', eye: '#2b2a26' },
  ],
  crane: [{ white: '#e4dfd5', grey: '#a8a296', line: '#8f887d', black: '#2b2a26', red: '#a6464f', beak: '#6c675f' }],
  word: [{ a: '#22335c', b: '#3d60a2', c: '#5c58a2', d: '#2e7286', pale: '#c6d9f2', spot: '#a39ddc', edge: '#18233f' }],
};

/* ================================================================ the drawings, in a 100 × 100 design space */
const path = (fn) => { const p = new Path2D(); fn(p); return p; };
const radial = (c, x, y, r, stops) => { const g = c.createRadialGradient(x, y, r * 0.05, x, y, r); stops.forEach(([o, col]) => g.addColorStop(o, col)); return g; };
const linear = (c, x0, y0, x1, y1, stops) => { const g = c.createLinearGradient(x0, y0, x1, y1); stops.forEach(([o, col]) => g.addColorStop(o, col)); return g; };
const dot = (c, x, y, r, col) => { c.fillStyle = col; c.beginPath(); c.arc(x, y, r, 0, TAU); c.fill(); };

const DRAW = {
  word(c, f, P) {
    /* «SKAZ» in heavy type, filled like a wing: three hues that drift across, a dark margin, pale spots */
    c.save();
    c.font = '850 40px "SKAZ Inter", Inter, system-ui, sans-serif';
    c.textAlign = 'center'; c.textBaseline = 'middle';
    if ('letterSpacing' in c) c.letterSpacing = '5px';   // a cell of air between the letters, so they read on the grid
    const w = c.measureText('SKAZ').width, k = 94 / w;
    c.translate(50, 50); c.scale(k, k);
    const sh = Math.sin(f * TAU) * 0.12;
    c.fillStyle = linear(c, -w / 2, -16, w / 2, 16, [[0, P.a], [0.3 + sh, P.b], [0.62 - sh, P.c], [1, P.d]]);
    c.fillText('SKAZ', 0, 1);
    c.globalCompositeOperation = 'source-atop';
    for (let i = 0; i < 9; i += 1) {
      const x = -w / 2 + ((i + 0.5) / 9) * w + Math.sin(i * 2.3) * 4, y = Math.cos(i * 1.7) * 9;
      dot(c, x, y, 1.6 + (i % 3) * 0.6, i % 2 ? P.pale : P.spot);
    }
    c.fillStyle = linear(c, 0, -20, 0, 20, [[0, 'rgba(255,255,255,0.22)'], [0.5, 'rgba(255,255,255,0)'], [1, 'rgba(0,0,0,0.12)']]);
    c.fillRect(-w, -30, w * 2, 60);
    c.globalCompositeOperation = 'source-over';
    c.lineWidth = 2; c.strokeStyle = P.edge; c.strokeText('SKAZ', 0, 1);
    c.restore();
  },
  butterfly(c, f, P, tmp, lc) {
    const open = 0.55 + 0.45 * Math.abs(Math.cos(Math.PI * f));
    const fore = path((p) => { p.moveTo(51, 44); p.bezierCurveTo(60, 30, 78, 13, 94, 15); p.bezierCurveTo(98, 28, 93, 42, 85, 49); p.bezierCurveTo(73, 55, 61, 55, 51, 52); p.closePath(); });
    const hind = path((p) => { p.moveTo(51, 53); p.bezierCurveTo(66, 51, 83, 57, 81, 70); p.bezierCurveTo(79, 83, 64, 89, 56, 81); p.bezierCurveTo(53, 73, 51, 63, 51, 53); p.closePath(); });
    for (const side of [1, -1]) {
      c.save();
      c.translate(50, 0); c.scale(side * open, 1); c.translate(-50, 0);
      c.fillStyle = radial(c, 52, 50, 52, [[0, P.deep], [0.34, P.mid], [0.7, P.light], [0.92, P.pale]]);
      c.fill(fore);
      c.save(); c.clip(fore);
      c.lineWidth = 7; c.strokeStyle = P.edge; c.stroke(fore);
      c.globalAlpha = 0.55; c.lineWidth = 0.9; c.strokeStyle = P.vein;
      for (const [x, y] of [[92, 18], [93, 30], [87, 44], [75, 53]]) { c.beginPath(); c.moveTo(52, 49); c.quadraticCurveTo((52 + x) / 2 + 2, (49 + y) / 2 - 4, x, y); c.stroke(); }
      c.globalAlpha = 1;
      for (const [x, y] of [[91, 21], [92, 29], [89, 37], [85, 44]]) dot(c, x, y, 1.4, P.dots);
      c.restore();
      c.fillStyle = radial(c, 52, 56, 38, [[0, P.deep], [0.42, P.mid2], [0.82, P.light2], [1, P.pale]]);
      c.fill(hind);
      c.save(); c.clip(hind);
      c.lineWidth = 5; c.strokeStyle = P.edge; c.stroke(hind);
      dot(c, 70, 72, 4.6, P.edge); dot(c, 70, 72, 2.7, P.eye); dot(c, 69.2, 71.1, 1, P.dots);
      c.restore();
      c.restore();
    }
    c.fillStyle = P.body;
    c.beginPath(); c.ellipse(50, 55, 2.7, 15, 0, 0, TAU); c.fill();
    dot(c, 50, 37.6, 3.3, P.body);
    lc.strokeStyle = P.body; lc.lineWidth = 2.6;
    for (const s of [-1, 1]) {
      lc.beginPath(); lc.moveTo(50 + s * 1.2, 35); lc.quadraticCurveTo(50 + s * 4, 22, 50 + s * 9, 8); lc.stroke();
      dot(lc, 50 + s * 9.4, 6.6, 3.2, P.body);
    }
  },
  moth(c, f, P, tmp, lc) {
    const open = 0.62 + 0.38 * Math.abs(Math.cos(Math.PI * f));
    const fore = path((p) => { p.moveTo(51, 41); p.bezierCurveTo(62, 27, 82, 17, 97, 19); p.bezierCurveTo(93, 26, 94, 33, 91, 40); p.bezierCurveTo(84, 50, 66, 55, 51, 53); p.closePath(); });
    const hind = path((p) => { p.moveTo(51, 52); p.bezierCurveTo(66, 51, 84, 55, 86, 66); p.bezierCurveTo(85, 78, 67, 84, 56, 76); p.bezierCurveTo(52, 69, 51, 61, 51, 52); p.closePath(); });
    for (const side of [1, -1]) {
      c.save();
      c.translate(50, 0); c.scale(side * open, 1); c.translate(-50, 0);
      for (const [w, cx, cy, er] of [[fore, 76, 37, 6.4], [hind, 70, 66, 7.6]]) {
        c.fillStyle = radial(c, 50, 50, 50, [[0, P.deep], [0.38, P.mid], [0.72, P.light], [1, P.mid]]);
        c.fill(w);
        c.save(); c.clip(w);
        c.strokeStyle = P.pale; c.lineWidth = 3.2; c.globalAlpha = 0.9;   // the pale band across both wings
        c.beginPath(); c.arc(50, 50, 33, -1.2, 1.25); c.stroke();
        c.globalAlpha = 1;
        dot(c, cx, cy, er, P.ring); dot(c, cx, cy, er * 0.66, P.eye); dot(c, cx - er * 0.18, cy - er * 0.2, er * 0.24, P.pale);
        c.lineWidth = 4.5; c.strokeStyle = P.edge; c.stroke(w);
        c.restore();
      }
      c.restore();
    }
    c.fillStyle = linear(c, 46, 0, 54, 0, [[0, P.body], [0.5, P.fur], [1, P.body]]);
    c.beginPath(); c.ellipse(50, 53, 4.3, 14, 0, 0, TAU); c.fill();
    dot(c, 50, 38.5, 3.6, P.body);
    lc.strokeStyle = P.fur; lc.lineWidth = 3;
    for (const s of [-1, 1]) { lc.beginPath(); lc.moveTo(50 + s * 1.5, 36); lc.quadraticCurveTo(50 + s * 6, 26, 50 + s * 14, 21); lc.stroke(); }
  },
  jelly(c, f, P, tmp, lc) {
    const p = 1 + 0.1 * Math.sin(TAU * f);
    const bw = 31 * p, bh = 25 / p, cy = 36;
    c.lineCap = 'round';
    for (let k = 0; k < 7; k += 1) {
      const x0 = 50 + (k - 3) * bw / 3.5;
      lc.lineCap = 'round';
      lc.beginPath(); lc.moveTo(x0, cy + 2);
      for (let y = cy + 2; y <= 97; y += 3) { const t = (y - cy) / 60; lc.lineTo(x0 + Math.sin(y * 0.12 - TAU * f + k) * 3.6 * t + (k - 3) * t * 2.2, y); }
      lc.strokeStyle = P.tent; lc.lineWidth = 2.4; lc.stroke();
    }
    for (const s of [-1, 1]) {
      c.beginPath(); c.moveTo(50 + s * 4, cy + 2);
      for (let y = cy + 2; y <= 80; y += 2) { const t = (y - cy) / 44; c.lineTo(50 + s * (4 + t * 6) + Math.sin(y * 0.25 - TAU * f * 1.3) * 2.4 * t, y); }
      c.lineWidth = 5; c.strokeStyle = linear(c, 0, cy, 0, 82, [[0, P.arm1], [1, P.arm2]]); c.stroke();
    }
    const bell = path((q) => {
      q.ellipse(50, cy + 2, bw, bh, 0, Math.PI, TAU);
      for (let x = 50 + bw; x >= 50 - bw; x -= 2) q.lineTo(x, cy + 2 + 1.8 * Math.abs(Math.sin((x - 50) * 0.32 + TAU * f)));
      q.closePath();
    });
    c.fillStyle = radial(c, 50, cy - bh * 0.45, bw * 1.15, [[0, P.glow], [0.42, P.mid], [0.82, P.deep], [1, P.edge]]);
    c.fill(bell);
    c.save(); c.clip(bell);
    c.globalAlpha = 0.75; c.fillStyle = P.inner;
    c.beginPath(); c.ellipse(50, cy - 3, bw * 0.42, bh * 0.36, 0, 0, TAU); c.fill();
    c.globalAlpha = 0.5; c.strokeStyle = P.glow; c.lineWidth = 1.2;
    for (let k = -2; k <= 2; k += 1) { c.beginPath(); c.moveTo(50 + k * 4, cy - bh * 0.9); c.quadraticCurveTo(50 + k * 9, cy - bh * 0.3, 50 + k * 12, cy + 2); c.stroke(); }
    c.globalAlpha = 1;
    c.lineWidth = 3; c.strokeStyle = P.rim; c.stroke(bell);
    c.restore();
  },
  dragonfly(c, f, P) {
    const vib = Math.sin(TAU * f) * 0.16;
    const wing = (ax, len, w, ang) => {
      c.save(); c.translate(ax, 50); c.rotate(ang);
      const wp = path((q) => q.ellipse(0, -len / 2, w, len / 2, 0, 0, TAU));
      c.fillStyle = linear(c, 0, 0, 0, -len, [[0, P.wing1], [1, P.wing2]]); c.fill(wp);
      c.strokeStyle = P.vein; c.lineWidth = 0.7; c.stroke(wp);
      c.beginPath(); c.moveTo(0, -1); c.lineTo(-w * 0.2, -len * 0.95); c.stroke();
      c.fillStyle = P.stigma; c.fillRect(-w * 0.55, -len * 0.86, w * 1.1, 2.4);
      c.restore();
    };
    for (const s of [1, -1]) {
      c.save(); c.translate(0, 50); c.scale(1, s); c.translate(0, -50);
      wing(57, 37, 5, -0.5 + vib); wing(63, 39, 4.6, -0.18 + vib);
      c.restore();
    }
    for (let k = 0; k < 10; k += 1) {
      const x = 9 + k * 4.9, h = 2.3 + (k / 9) * 1.5;
      c.fillStyle = linear(c, 0, 50 - h, 0, 50 + h, [[0, k % 2 ? P.seg2 : P.seg1], [0.5, P.seg2], [1, k % 2 ? P.seg2 : P.seg1]]);
      c.beginPath(); c.ellipse(x + 2.4, 50, 2.7, h, 0, 0, TAU); c.fill();
      c.fillStyle = P.joint; c.fillRect(x + 4.6, 50 - h * 0.8, 0.7, h * 1.6);
    }
    c.fillStyle = radial(c, 61, 49, 8, [[0, P.th1], [1, P.th2]]);
    c.beginPath(); c.ellipse(62, 50, 7.4, 5.6, 0, 0, TAU); c.fill();
    for (const s of [-1, 1]) { c.fillStyle = radial(c, 72, 50 + s * 3.6, 4.8, [[0, P.eye1], [1, P.eye2]]); c.beginPath(); c.arc(72, 50 + s * 3.6, 4.4, 0, TAU); c.fill(); }
  },
  koi(c, f, P, tmp) {
    /* drawn straight, then bent column by column into a swimming curve */
    const t = tmp.getContext('2d');
    t.setTransform(1, 0, 0, 1, 0, 0); t.clearRect(0, 0, M, M);
    t.setTransform(M / 100, 0, 0, M / 100, 0, 0);
    t.lineCap = 'round'; t.lineJoin = 'round';
    const sway = Math.sin(TAU * f);
    const tail = path((q) => { q.moveTo(31, 48); q.bezierCurveTo(22, 40, 14, 33 - sway * 3, 7, 36 - sway * 4); q.bezierCurveTo(12, 44, 15, 48, 14, 50); q.bezierCurveTo(15, 52, 12, 56, 7, 64 - sway * 4); q.bezierCurveTo(14, 67 - sway * 3, 22, 60, 31, 52); q.closePath(); });
    t.fillStyle = P.fin; t.fill(tail);
    t.strokeStyle = P.finLine; t.lineWidth = 0.8; t.globalAlpha = 0.7;
    for (let k = -3; k <= 3; k += 1) { t.beginPath(); t.moveTo(30, 50 + k * 0.6); t.lineTo(10, 50 + k * 4.4 - sway * 3); t.stroke(); }
    t.globalAlpha = 1;
    for (const s of [-1, 1]) {
      const fin = path((q) => { q.moveTo(70, 50 + s * 9); q.quadraticCurveTo(64 + sway, 50 + s * 22, 57, 50 + s * 21); q.quadraticCurveTo(62, 50 + s * 13, 66, 50 + s * 9); q.closePath(); });
      t.fillStyle = P.fin; t.fill(fin); t.strokeStyle = P.finLine; t.lineWidth = 0.7; t.stroke(fin);
    }
    const body = path((q) => { q.moveTo(89, 50); q.bezierCurveTo(89, 40, 77, 37, 63, 38); q.bezierCurveTo(49, 39, 39, 44, 30, 48); q.lineTo(30, 52); q.bezierCurveTo(39, 56, 49, 61, 63, 62); q.bezierCurveTo(77, 63, 89, 60, 89, 50); q.closePath(); });
    t.fillStyle = linear(t, 0, 37, 0, 63, [[0, P.shade], [0.5, P.white], [1, P.shade]]); t.fill(body);
    t.save(); t.clip(body);
    for (const [x, y, rx, ry] of [[75, 45, 10, 6.5], [57, 55, 9.5, 5.5], [43, 47, 7, 4.2], [83, 52, 4, 3]]) {
      t.fillStyle = radial(t, x, y, Math.max(rx, ry), [[0, P.red1], [0.7, P.red2], [1, 'rgba(0,0,0,0)']]);
      t.beginPath(); t.ellipse(x, y, rx, ry, 0.2, 0, TAU); t.fill();
    }
    t.fillStyle = P.ink;
    for (const [x, y, rx, ry] of [[61, 43.5, 3.2, 2], [39, 53, 2.6, 1.7], [69, 58, 2, 1.4]]) { t.beginPath(); t.ellipse(x, y, rx, ry, 0, 0, TAU); t.fill(); }
    t.globalAlpha = 0.45; t.strokeStyle = P.shade; t.lineWidth = 1; t.beginPath(); t.moveTo(84, 50); t.lineTo(34, 50); t.stroke(); t.globalAlpha = 1;
    t.restore();
    t.strokeStyle = P.line; t.lineWidth = 1.3; t.stroke(body);
    dot(t, 83, 45.5, 1.3, P.eye); dot(t, 83, 54.5, 1.3, P.eye);
    c.setTransform(1, 0, 0, 1, 0, 0);
    for (let x = 0; x < M; x += 1) {
      const u = clamp((89 - (x * 100) / M) / 60, 0, 1.4);
      const dy = (6.5 * Math.pow(u, 1.6) * Math.sin(TAU * f - u * 2.4) * M) / 100;
      c.drawImage(tmp, x, 0, 1, M, x, dy, 1, M);
    }
  },
  crane(c, f, P, tmp, lc) {
    const beat = Math.cos(TAU * f), span = 33 + 11 * beat;
    for (const s of [-1, 1]) {
      const w = path((q) => { q.moveTo(57, 50); q.bezierCurveTo(61, 50 - s * span * 0.5, 55, 50 - s * span * 0.95, 45, 50 - s * span); q.bezierCurveTo(38, 50 - s * span * 0.86, 35, 50 - s * span * 0.45, 40, 50); q.closePath(); });
      c.fillStyle = linear(c, 0, 50, 0, 50 - s * span, [[0, P.white], [0.55, P.white], [0.8, P.grey], [1, P.black]]);
      c.fill(w);
      c.save(); c.clip(w);
      c.strokeStyle = P.black; c.lineWidth = 6; c.globalAlpha = 0.85;
      c.beginPath(); c.moveTo(40, 50); c.bezierCurveTo(35, 50 - s * span * 0.45, 38, 50 - s * span * 0.86, 45, 50 - s * span); c.stroke();
      c.globalAlpha = 0.5; c.lineWidth = 0.8; c.strokeStyle = P.grey;
      for (let k = 1; k <= 4; k += 1) { c.beginPath(); c.moveTo(50, 50 - s * span * 0.1 * k); c.lineTo(39 - k, 50 - s * span * (0.2 + k * 0.17)); c.stroke(); }
      c.globalAlpha = 1;
      c.restore();
      c.strokeStyle = P.line; c.lineWidth = 0.9; c.stroke(w);
    }
    c.fillStyle = linear(c, 0, 44, 0, 56, [[0, P.grey], [0.5, P.white], [1, P.grey]]);
    c.beginPath(); c.ellipse(50, 50, 15, 5.8, 0, 0, TAU); c.fill();
    c.strokeStyle = P.line; c.lineWidth = 0.8; c.stroke();
    c.fillStyle = P.black; c.beginPath(); c.ellipse(35, 50, 4.5, 3.6, 0, 0, TAU); c.fill();
    c.strokeStyle = P.black; c.lineWidth = 2.4;
    c.beginPath(); c.moveTo(63, 50); c.quadraticCurveTo(74, 48.6, 84, 50); c.stroke();
    dot(c, 86.5, 50, 3.1, P.black); dot(c, 87.2, 48.9, 1.6, P.red); dot(c, 86, 51.4, 1.1, P.white);
    lc.strokeStyle = P.beak; lc.lineWidth = 2.4; lc.beginPath(); lc.moveTo(89.5, 50); lc.lineTo(99, 50.6); lc.stroke();
    lc.strokeStyle = P.black; lc.lineWidth = 2.4;
    for (const s of [-1, 1]) { lc.beginPath(); lc.moveTo(36, 50 + s * 1.6); lc.lineTo(4, 50 + s * 3.6); lc.stroke(); }
  },
};

/* ================================================================ masters: FR frames × 128² RGBA per species colour */
const masters = new Map();   // `${k}:${variant}:${dark}` → Uint8ClampedArray[]
let scratch = null, tmpCv = null, lineCv = null;
const canvasOf = (w, h) => { const cv = document.createElement('canvas'); cv.width = w; cv.height = h; return cv; };
function master(k, vi, dark) {
  const key = `${k}:${vi}:${dark ? 1 : 0}`;
  let frames = masters.get(key);
  if (frames) return frames;
  scratch = scratch || canvasOf(M, M);
  tmpCv = tmpCv || canvasOf(M, M);
  lineCv = lineCv || canvasOf(M, M);
  const c = scratch.getContext('2d', { willReadFrequently: true });
  const lc = lineCv.getContext('2d', { willReadFrequently: true });
  const P = PAL[k][vi % PAL[k].length];
  frames = [];
  for (let i = 0; i < FR; i += 1) {
    for (const x of [c, lc]) {
      x.setTransform(1, 0, 0, 1, 0, 0); x.clearRect(0, 0, M, M);
      x.setTransform(M / 100, 0, 0, M / 100, 0, 0);
      x.lineCap = 'round'; x.lineJoin = 'round'; x.globalAlpha = 1;
    }
    DRAW[k](c, i / FR, P, tmpCv, lc);
    const b = c.getImageData(0, 0, M, M).data, l = lc.getImageData(0, 0, M, M).data;
    if (dark) {   // night: lift the drawing toward light and keep its colour (a lift alone turns blue to grey)
      for (const d of [b, l]) {
        for (let j = 0; j < d.length; j += 4) {
          let r = d[j] + (255 - d[j]) * 0.16, g = d[j + 1] + (255 - d[j + 1]) * 0.16, bb = d[j + 2] + (255 - d[j + 2]) * 0.16;
          const L = 0.2126 * r + 0.7152 * g + 0.0722 * bb;
          d[j] = L + (r - L) * 1.35; d[j + 1] = L + (g - L) * 1.35; d[j + 2] = L + (bb - L) * 1.35;
        }
      }
    }
    frames.push({ b, l });
  }
  masters.set(key, frames);
  return frames;
}

/* ================================================================ cells: what the grid sees under one creature */
const TAPS = [[0, 0], [-0.5, -0.5], [0.5, -0.5], [-0.5, 0.5], [0.5, 0.5]];
const RAMP = ['·', ':', '+', '/', '\\', 'o', '*', '#'];
const strCache = new Map();
const rgbStr = (r, g, b) => {
  const key = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
  let s = strCache.get(key);
  if (!s) { s = `rgb(${(r >> 3) * 8 + 4},${(g >> 3) * 8 + 4},${(b >> 3) * 8 + 4})`; strCache.set(key, s); }
  return s;
};
/* the small marks inside cells, drawn once (white and black rows) and copied: thousands of fillText a frame cost ~10 ms */
let atlasCv = null, atlasDpr = 0, atlasCell = 0;
function atlas(dpr, CELL) {
  if (atlasCv && atlasDpr === dpr && atlasCell === CELL) return atlasCv;
  atlasCell = CELL;
  atlasDpr = dpr;
  atlasCv = canvasOf(RAMP.length * CELL * dpr, 2 * CELL * dpr);
  const c = atlasCv.getContext('2d');
  c.scale(dpr, dpr);
  c.font = '600 9px ui-monospace, "SF Mono", Menlo, Consolas, monospace';
  c.textAlign = 'center'; c.textBaseline = 'middle';
  RAMP.forEach((ch, i) => { c.fillStyle = '#fff'; c.fillText(ch, i * CELL + CELL / 2, CELL / 2 + 0.5); c.fillStyle = '#000'; c.fillText(ch, i * CELL + CELL / 2, CELL * 1.5 + 0.5); });
  return atlasCv;
}
const glows = {};
const glowOf = (k) => {
  if (glows[k]) return glows[k];
  const cv = canvasOf(64, 64), c = cv.getContext('2d');
  const g = c.createRadialGradient(32, 32, 0, 32, 32, 32);
  g.addColorStop(0, GLOW[k]); g.addColorStop(1, GLOW[k].replace(/[\d.]+\)$/, '0)'));
  c.fillStyle = g; c.fillRect(0, 0, 64, 64);
  return (glows[k] = cv);
};
const lineGlyph = (phi) => { const a = ((phi % Math.PI) + Math.PI) % Math.PI; return a < 0.39 || a >= 2.75 ? '-' : a < 1.18 ? '\\' : a < 1.96 ? '|' : '/'; };

/* one creature → list of cells: [x, y, kind (1 fill, 2 glyph), r, g, b, alpha, char] flattened into out */
function cellsOf(cr, out, w, h, cs = 12, dark = ZOOSTATE.dark) {
  out.length = 0;
  const sp = SPECIES[cr.k];
  const frames = master(cr.k, cr.vi, dark);
  const F = frames[Math.floor(((cr.ph % 1) + 1) % 1 * FR) % FR], fr = F.b, ln = F.l;
  const spanPx = cr.size * cs;
  const per = M / spanPx;                 // master px per screen px
  const q = (cs * per) / 2;             // half a cell, in master px
  const dir = sp.turn && cr.vx < 0 ? -1 : 1;
  const th = cr.th, ca = Math.cos(th), sa = Math.sin(th);
  const R = spanPx * sp.reach;
  const i0 = Math.floor((cr.x - R) / cs), i1 = Math.ceil((cr.x + R) / cs);
  const j0 = Math.floor((cr.y - R) / cs), j1 = Math.ceil((cr.y + R) / cs);
  const al = [0, 0, 0, 0, 0];
  for (let j = j0; j <= j1; j += 1) {
    const py = j * cs + cs / 2;
    if (py < -cs || py > h + cs) continue;
    for (let i = i0; i <= i1; i += 1) {
      const px = i * cs + cs / 2;
      if (px < -cs || px > w + cs) continue;
      const sx = (px - cr.x) * dir, sy = py - cr.y;
      const lx = sx * ca + sy * sa, ly = -sx * sa + sy * ca;
      const mx = M / 2 + lx * per, my = M / 2 + ly * per;
      if (mx < -q || my < -q || mx > M + q || my > M + q) continue;
      let A = 0, r = 0, g = 0, b = 0;
      for (let t = 0; t < 5; t += 1) {
        const x = (mx + TAPS[t][0] * q) | 0, y = (my + TAPS[t][1] * q) | 0;
        if (x < 0 || y < 0 || x >= M || y >= M) { al[t] = 0; continue; }
        const o = (y * M + x) * 4, a = fr[o + 3];
        al[t] = a; A += a; r += fr[o] * a; g += fr[o + 1] * a; b += fr[o + 2] * a;
      }
      const cov = A / (5 * 255);
      if (cov >= 0.2) {   // a solid part: a tinted cell
        out.push(px, py, 1, r / A, g / A, b / A, Math.min(1, (dark ? 0.66 : 0.52) + cov * 0.55), '');
        continue;
      }
      /* a thin part (antenna, leg, tentacle, beak): which way does the line run through this cell? */
      /* presence from the cell itself, direction from a window a cell wider, so a line as thick as a cell still has a way */
      let W = 0, Wc = 0, mx0 = 0, my0 = 0, sxx = 0, syy = 0, sxy = 0, lr = 0, lg = 0, lb = 0;
      for (let v = -2; v <= 2; v += 1) {
        for (let u = -2; u <= 2; u += 1) {
          const x = (mx + u * q * 0.9) | 0, y = (my + v * q * 0.9) | 0;
          if (x < 0 || y < 0 || x >= M || y >= M) continue;
          const o = (y * M + x) * 4, a = ln[o + 3];
          if (!a) continue;
          W += a; mx0 += u * a; my0 += v * a; sxx += u * u * a; syy += v * v * a; sxy += u * v * a;
          if (u >= -1 && u <= 1 && v >= -1 && v <= 1) { Wc += a; lr += ln[o] * a; lg += ln[o + 1] * a; lb += ln[o + 2] * a; }
        }
      }
      if (Wc < 255 * 0.6) {
        if (cov > 0.08) out.push(px, py, 1, r / A, g / A, b / A, 0.3 + cov, '');
        continue;
      }
      mx0 /= W; my0 /= W;
      const cxx = sxx / W - mx0 * mx0, cyy = syy / W - my0 * my0, cxy = sxy / W - mx0 * my0;
      const tr = cxx + cyy, det = cxx * cyy - cxy * cxy, disc = Math.sqrt(Math.max(0, (tr * tr) / 4 - det));
      const l1 = tr / 2 + disc, l2 = tr / 2 - disc;
      let ch;
      if (l1 < 0.12 || l1 < l2 * 1.7) ch = Wc > 255 * 4 ? 'o' : '·';
      else {
        const phi = 0.5 * Math.atan2(2 * cxy, cxx - cyy);   // the line's direction in the drawing
        const ux = Math.cos(phi), uy = Math.sin(phi);
        ch = lineGlyph(Math.atan2(ux * sa + uy * ca, (ux * ca - uy * sa) * dir));
      }
      out.push(px, py, 2, lr / Wc, lg / Wc, lb / Wc, Math.min(1, 0.6 + Wc / (255 * 5)), ch);
    }
  }
  return out;
}

/* ================================================================ shared state of the mounted sheet */
const ZOOSTATE = { dark: false };
let wordSeen = false;

export function mount(hm, cfg) {
  const L = H.life(hm);
  const CELL = 12 * H.scale();
  const stage = $('.h8-zoo', hm);
  if (!stage || !window.CanvasRenderingContext2D || !window.Path2D) { L.stop(); return; }
  const cv = $('canvas', stage);
  const center = $('.hm-center', hm);
  const R = H.seeded(49);
  let C = null, zone = { l: 0, t: 0, r: 0, b: 0 }, col = {};
  const ptr = { x: -1e4, y: -1e4, on: false, restX: 0, restY: 0, restT: 0 };
  const pool = [], parts = [], ripples = [], trail = [];
  const sizeOf = (k, jit) => SIZES[cfg.size] * SPECIES[k].span * jit;

  const plan = () => {
    if (!cfg.on) return {};
    const total = COUNTS[cfg.count];
    const sum = cfg.species.reduce((s, k) => s + SPECIES[k].weight, 0) || 1;
    const want = {};
    cfg.species.forEach((k) => { want[k] = Math.max(1, Math.round((total * SPECIES[k].weight) / sum)); });
    if (cfg.species.length === 1) want[cfg.species[0]] = total;
    return want;
  };
  const spawn = (k, edge) => {
    const sp = SPECIES[k], jit = 0.82 + R() * 0.34;
    const c = { k, vi: Math.floor(R() * PAL[k].length), x: 0, y: 0, vx: 0, vy: 0, h: R() * TAU, ph: R(), seed: R() * TAU, th: 0, hurry: 0,
      jit, size: sizeOf(k, jit), enter: !!edge, leave: false, burst: null, perch: null, perched: false };
    if (edge) {
      const side = Math.floor(R() * 4), m = c.size * CELL * 0.7;
      c.x = side === 0 ? -m : side === 1 ? C.w + m : R() * C.w;
      c.y = side === 2 ? -m : side === 3 ? C.h + m : R() * C.h;
      const a = Math.atan2(C.h / 2 - c.y, C.w / 2 - c.x); c.vx = Math.cos(a) * sp.speed * 1.6; c.vy = Math.sin(a) * sp.speed * 1.6; c.h = a;
    } else {
      /* best of many candidates: outside the question, inside the sheet, as far as possible from the others */
      const m = c.size * CELL * 0.5, mz = m * 0.45;
      let best = -1, bx = C.w / 2, by = 30;
      for (let t = 0; t < 64; t += 1) {
        const x = m * 0.5 + R() * (C.w - m), y = m * 0.4 + R() * (C.h - m * 0.8);
        if (x > zone.l - mz && x < zone.r + mz && y > zone.t - mz && y < zone.b + mz) continue;
        let d = 1e9;
        for (const o of pool) if (!o.leave) d = Math.min(d, Math.hypot(o.x - x, (o.y - y) * 1.3));
        if (d > best) { best = d; bx = x; by = y; }
      }
      c.x = bx; c.y = by;
      const a = R() * TAU; c.vx = Math.cos(a) * sp.speed; c.vy = Math.sin(a) * sp.speed * sp.vert;
    }
    pool.push(c);
    return c;
  };
  /* ---------------------------------------------------------------- r050 · the SKAZ word: rarely, for a few seconds */
  const wordSpan = () => Math.min(clamp(SIZES[cfg.size], 11, 16) * SPECIES.word.span, (C ? C.w * 0.5 : 600) / CELL);
  const spawnWord = (settled = false) => {
    if (!C || pool.some((c) => c.k === 'word')) return;
    const now = performance.now(), size = wordSpan(), half = size * CELL * 0.5, hh = size * CELL * 0.17;
    const up = zone.t > hh * 2 + 28;
    const y = up ? Math.max(hh + 8, zone.t / 2) : Math.min(C.h - hh - 8, zone.b + (C.h - zone.b) / 2);
    const x = clamp(C.w / 2 + (R() - 0.5) * C.w * 0.22, half + 8, C.w - half - 8);
    const wd = { k: 'word', vi: 0, x, y, y0: y, vx: 0, vy: 0, h: 0, ph: 0, seed: R() * TAU, th: 0, hurry: 0, jit: 1, size,
      enter: false, leave: false, burst: settled ? null : now, t0: now, phase: settled ? 'hold' : 'in', still: settled };
    pool.push(wd);
    wordSeen = true;
    if (settled) return;
    cellsOf(wd, buf, C.w, C.h, CELL);
    for (let n = 0; n < buf.length; n += 8) {   // the cells gather out of the air into the letters
      if (buf[n + 2] !== 1) continue;
      const a = R() * TAU, d = 60 + R() * 220;
      parts.push({ owner: wd, x: buf[n] + Math.cos(a) * d, y: buf[n + 1] + Math.sin(a) * d * 0.6, ox: buf[n] - wd.x, oy: buf[n + 1] - wd.y,
        vx: (R() - 0.5) * 30, vy: (R() - 0.5) * 30, s: rgbStr(buf[n + 3], buf[n + 4], buf[n + 5]), a: buf[n + 6], t0: now - R() * 120 });
    }
  };
  const stepWord = (c, dt, t, now) => {
    const age = (now - c.t0) / 1000;
    c.ph += dt * SPECIES.word.flap;
    if (c.phase === 'in' && age > 1.2) c.phase = 'hold';
    if (c.phase === 'hold') {
      c.y = c.y0 + Math.sin(t * 1.3 + c.seed) * 3;
      c.th = Math.sin(t * 0.9 + c.seed) * 0.025;
      if (!c.still && age > 4.4) c.phase = 'drift';
    } else if (c.phase === 'drift') {   // off it floats, like a kite let go
      c.vx = Math.min(110, c.vx + dt * 46); c.vy = Math.max(-26, c.vy - dt * 8);
      c.x += c.vx * dt; c.y += c.vy * dt; c.th += (0.06 - c.th) * Math.min(1, dt);
      if (c.x - c.size * CELL * 0.5 > C.w + 24 || c.y < -c.size * CELL * 0.3) c.gone = true;
    }
  };
  /* a click on the word: it breaks into butterflies that scatter and, after a while, leave */
  const toButterflies = (wd, now) => {
    const cs = wd.lastCells || [];
    for (let n = 0; n < cs.length; n += 4) {
      const ox = cs[n] - wd.x, oy = cs[n + 1] - wd.y, d = Math.hypot(ox, oy) || 1, v = 120 + Math.random() * 200;
      parts.push({ owner: null, x: cs[n], y: cs[n + 1], vx: (ox / d) * v, vy: (oy / d) * v - 40, s: cs[n + 2], a: cs[n + 3], t0: now });
    }
    const n = 10, cells = cs.length / 4;
    for (let i = 0; i < n; i += 1) {
      const k = Math.floor(((i + R() * 0.8) / n) * cells) * 4, x = cs[k] ?? wd.x, y = cs[k + 1] ?? wd.y;
      const a = Math.atan2(y - wd.y - 30, x - wd.x);
      pool.push({ k: 'butterfly', vi: i % PAL.butterfly.length, x, y, vx: Math.cos(a) * 150, vy: Math.sin(a) * 120 - 50, h: a, ph: R(), seed: R() * TAU, th: 0,
        hurry: 1.6, jit: 0.8 + R() * 0.2, size: SIZES[cfg.size] * 0.5, enter: false, leave: false, burst: null, perch: null, perched: false,
        temp: true, until: now + 6500 + R() * 3500 });
    }
    wd.gone = true;
  };
  /* bring the sheet in line with cfg: keep who stays, send off who's gone, fly in who's new */
  const apply = (fromEdges = true) => {
    const want = plan();
    const have = {};
    const own = (c) => !c.leave && !c.temp && c.k !== 'word';
    pool.forEach((c) => { if (own(c)) have[c.k] = (have[c.k] || 0) + 1; });
    if (!cfg.on) pool.forEach((c) => { if (c.k === 'word') c.gone = true; });
    pool.forEach((c) => {
      if (!own(c)) return;
      if (!want[c.k] || have[c.k] > want[c.k]) { c.leave = true; c.perch = null; c.perched = false; have[c.k] -= 1; }
      c.size = c.size || sizeOf(c.k, c.jit);
    });
    for (const [k, n] of Object.entries(want)) for (let i = have[k] || 0; i < n; i += 1) spawn(k, fromEdges);
  };
  const layout = () => {
    C = H.fit(cv);
    const a = stage.getBoundingClientRect(), b = center.getBoundingClientRect();
    zone = { l: b.left - a.left - 30, t: b.top - a.top - 26, r: b.right - a.left + 30, b: b.bottom - a.top + 22 };
  };
  const paint = () => {
    col = H.colours(stage, { bg: 'var(--kb-bg)', ink: 'var(--kb-text)', accent: 'var(--kb-accent)', faint: 'var(--kb-muted)' });
    const [r, g, b] = H.rgbOf(col.bg);
    ZOOSTATE.dark = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255 < 0.5;
  };
  const inZone = (x, y, pad = 0) => x > zone.l - pad && x < zone.r + pad && y > zone.t - pad && y < zone.b + pad;
  /* r050: how much of a cell shows near the question — a soft falloff, not a hard rectangle. 1 far away, `low` deep
     inside; the old hard edge read as a black square cutting the ripple off on the dark theme. */
  const veil = (x, y, low = 0.16) => {
    const dx = Math.max(zone.l - x, 0, x - zone.r), dy = Math.max(zone.t - y, 0, y - zone.b);
    let d = Math.hypot(dx, dy);
    if (!dx && !dy) d = -Math.min(x - zone.l, zone.r - x, y - zone.t, zone.b - y);
    const m = clamp((d + 26) / 70, 0, 1), sm = m * m * (3 - 2 * m);
    return low + (1 - low) * sm;
  };

  /* ---------------------------------------------------------------- behaviour */
  const step = (dt, t) => {
    const slow = H.typing(hm) ? 0.35 : 1;
    const now = performance.now();
    // a still cursor on empty paper invites the nearest butterfly to land
    if (ptr.on && now - ptr.restT > 1000 && !inZone(ptr.x, ptr.y, 10) && !pool.some((c) => c.perch)) {
      let best = null, bd = 1e9;
      for (const c of pool) {
        if (!SPECIES[c.k].perch || c.leave || c.burst) continue;
        const d = Math.hypot(c.x - ptr.x, c.y - ptr.y);
        if (d < bd) { bd = d; best = c; }
      }
      if (best && bd < 900) best.perch = { x: ptr.x + 14, y: ptr.y - 10 };
    }
    for (let n = pool.length - 1; n >= 0; n -= 1) {
      const c = pool[n], sp = SPECIES[c.k];
      if (c.k === 'word') { stepWord(c, dt, t, now); if (c.gone) pool.splice(n, 1); continue; }
      if (c.temp && !c.leave && now > c.until) c.leave = true;
      c.size += (sizeOf(c.k, c.jit) - c.size) * Math.min(1, dt * (c.temp ? 1.2 : 3.5));   // size changes glide
      if (c.perch) {
        const dx = c.perch.x - c.x, dy = c.perch.y - c.y, d = Math.hypot(dx, dy);
        if (d < 3) { c.perched = true; c.vx *= 0.5; c.vy *= 0.5; c.x += dx * 0.3; c.y += dy * 0.3; }
        else { const v = Math.min(sp.speed * 3, d * 2.2); c.vx += ((dx / d) * v - c.vx) * Math.min(1, dt * 5); c.vy += ((dy / d) * v - c.vy) * Math.min(1, dt * 5); }
        c.x += c.vx * dt; c.y += c.vy * dt;
        c.ph += dt * (c.perched ? 0.3 : sp.flap * 1.2);
        c.th += ((c.perched ? 0 : clamp(c.vx / (sp.speed * 4), -0.4, 0.4)) - c.th) * Math.min(1, dt * 4);
        continue;
      }
      c.h += (Math.sin(t * 0.7 + c.seed) * 0.9 + (R() - 0.5) * 2.4) * dt;
      const want = sp.speed * (c.hurry > 0 ? 2.6 : 1) * slow * (c.leave ? 2.2 : 1);
      let ax = (Math.cos(c.h) * want - c.vx) * 1.2, ay = (Math.sin(c.h) * want * sp.vert - c.vy) * 1.2;
      if (c.k === 'jelly') ay += (-sp.speed * 0.6 - c.vy) * 0.8;
      const rr = c.size * CELL;
      if (c.leave) {   // off the nearest edge
        const ex = c.x < C.w / 2 ? -1 : 1, ey = c.y < C.h / 2 ? -1 : 1;
        if (Math.min(c.x, C.w - c.x) < Math.min(c.y, C.h - c.y)) ax += ex * 600; else ay += ey * 600;
      } else if (!c.enter) {
        const ex = clamp(c.x, zone.l, zone.r), ey = clamp(c.y, zone.t, zone.b);
        let dx = c.x - ex, dy = c.y - ey, d = Math.hypot(dx, dy);
        if (d === 0) {
          const m = Math.min(c.x - zone.l, zone.r - c.x, c.y - zone.t, zone.b - c.y);
          dx = m === c.x - zone.l ? -1 : m === zone.r - c.x ? 1 : 0; dy = dx ? 0 : m === c.y - zone.t ? -1 : 1;
          ax += dx * 900; ay += dy * 900;
        } else if (d < rr * 0.42) { const k = ((rr * 0.42 - d) / (rr * 0.42)) * 220; ax += (dx / d) * k; ay += (dy / d) * k; }
        for (const o of pool) {
          if (o === c || o.leave) continue;
          const sx = c.x - o.x, sy = c.y - o.y, sd = Math.hypot(sx, sy), room = (rr + o.size * CELL) * 0.5;
          if (sd < room && sd > 0) { const k = ((room - sd) / room) * 140; ax += (sx / sd) * k; ay += (sy / sd) * k; }
        }
        if (ptr.on) {
          const px = c.x - ptr.x, py = c.y - ptr.y, pd = Math.hypot(px, py), reach = now - ptr.restT > 700 ? 70 : 150;
          if (pd < reach) { const k = (1 - pd / reach) * 520; ax += (px / (pd || 1)) * k; ay += (py / (pd || 1)) * k; c.hurry = Math.max(c.hurry, 0.6); }
        }
      } else if (c.x > 0 && c.y > 0 && c.x < C.w && c.y < C.h) c.enter = false;
      c.vx += ax * dt; c.vy += ay * dt;
      const v = Math.hypot(c.vx, c.vy), vmax = sp.speed * (c.leave ? 6 : 4);
      if (v > vmax) { c.vx *= vmax / v; c.vy *= vmax / v; }
      c.x += c.vx * dt; c.y += c.vy * dt;
      const m = rr * 0.75 + 20;
      if (c.leave || c.gone) { if (c.gone || c.x < -m || c.y < -m || c.x > C.w + m || c.y > C.h + m) pool.splice(n, 1); }
      else if (!c.enter) {
        if (c.x < -m) c.x = C.w + m - 4; else if (c.x > C.w + m) c.x = -m + 4;
        if (c.y < -m) c.y = C.h + m - 4; else if (c.y > C.h + m) c.y = -m + 4;
      }
      c.ph += dt * sp.flap * (c.hurry > 0 ? 1.7 : 1) * (0.6 + 0.4 * slow);
      const tilt = sp.turn ? clamp(Math.atan2(c.vy, Math.abs(c.vx)), -0.5, 0.5) : 0.45 * Math.sin(t * 0.32 + c.seed) + clamp(c.vx / (sp.speed * 4), -0.3, 0.3);
      c.th += (tilt - c.th) * Math.min(1, dt * 3);
      c.hurry = Math.max(0, c.hurry - dt);
    }
    // the burst cells: fly apart for a moment, then home in on the animal again
    for (let n = parts.length - 1; n >= 0; n -= 1) {
      const p = parts[n], age = (now - p.t0) / 1000, owner = p.owner;
      if (!owner) {   // cells of the word, scattering and fading
        p.vx *= 1 - dt * 1.6; p.vy *= 1 - dt * 1.6; p.x += p.vx * dt; p.y += p.vy * dt;
        if (age > 1.1) parts.splice(n, 1);
        continue;
      }
      if (age < 0.42) { p.vx *= 1 - dt * 2.6; p.vy *= 1 - dt * 2.6; p.x += p.vx * dt; p.y += p.vy * dt; }
      else {
        const tx = owner.x + p.ox, ty = owner.y + p.oy, k = Math.min(1, dt * (4 + (age - 0.42) * 14));
        p.x += (tx - p.x) * k; p.y += (ty - p.y) * k;
      }
      if (age > 1.25) parts.splice(n, 1);
    }
    for (const c of pool) if (c.burst && (now - c.burst) / 1000 > 1.2) c.burst = null;
    for (let n = ripples.length - 1; n >= 0; n -= 1) if ((now - ripples[n].t0) / 1000 > 1.1) ripples.splice(n, 1);
    for (let n = trail.length - 1; n >= 0; n -= 1) if ((now - trail[n].t0) / 1000 > 0.55) trail.splice(n, 1);
  };

  /* ---------------------------------------------------------------- drawing */
  const buf = [];
  const glyphs = [], marks = [];
  const draw = () => {
    const { ctx, w, h } = C;
    const now = performance.now();
    ctx.clearRect(0, 0, w, h);
    // the cursor's trail of cells (Pixel Trail)
    ctx.fillStyle = col.faint;
    for (const tr of trail) { ctx.globalAlpha = 0.16 * (1 - (now - tr.t0) / 550); ctx.fillRect(tr.i * CELL + 1, tr.j * CELL + 1, CELL - 2, CELL - 2); }
    // ripples through the grid (Background Ripple)
    ctx.fillStyle = col.accent;
    for (const rp of ripples) {
      const age = (now - rp.t0) / 1000, rad = age * 560, band = 26 + age * 30, fade = 1 - age / 1.1;
      const i0 = Math.floor((rp.x - rad - band) / CELL), i1 = Math.ceil((rp.x + rad + band) / CELL);
      const j0 = Math.floor((rp.y - rad - band) / CELL), j1 = Math.ceil((rp.y + rad + band) / CELL);
      for (let j = Math.max(0, j0); j <= Math.min(Math.ceil(h / CELL), j1); j += 1) {
        for (let i = Math.max(0, i0); i <= Math.min(Math.ceil(w / CELL), i1); i += 1) {
          const cx = i * CELL + CELL / 2, cy = j * CELL + CELL / 2;
          const d = Math.hypot(cx - rp.x, cy - rp.y), e = (d - rad) / band;
          if (e < -1.6 || e > 1.6) continue;
          ctx.globalAlpha = 0.24 * fade * Math.exp(-e * e * 2) * veil(cx, cy, 0.3);
          ctx.fillRect(i * CELL + 1, j * CELL + 1, CELL - 2, CELL - 2);
        }
      }
    }
    glyphs.length = 0; marks.length = 0;
    if (ZOOSTATE.dark) {   // a soft halo under each animal, as on a screen at night
      for (const c of pool) {
        if (c.burst) continue;
        const R = c.size * CELL * 0.62;
        ctx.globalAlpha = veil(c.x, c.y, 0.25);
        ctx.drawImage(glowOf(c.k), c.x - R, c.y - R, R * 2, R * 2);
      }
    }
    for (const c of pool) {
      if (c.burst) continue;
      cellsOf(c, buf, w, h, CELL);
      c.lastCells = c.lastCells || [];
      c.lastCells.length = 0;
      for (let n = 0; n < buf.length; n += 8) {
        const px = buf[n], py = buf[n + 1], kind = buf[n + 2];
        const r = buf[n + 3], g = buf[n + 4], b = buf[n + 5];
        const vl = veil(px, py), behind = vl < 0.55;
        if (kind === 2) { if (vl > 0.3) glyphs.push(px, py, rgbStr(r, g, b), buf[n + 6] * vl, buf[n + 7], 12); continue; }
        const a = buf[n + 6] * vl;
        const hs = (Math.imul((px / CELL) | 0, 73856093) ^ Math.imul((py / CELL) | 0, 19349663) ^ Math.imul(c.seed * 1000 | 0, 83492791)) >>> 0;
        const j = 1 + (((hs >>> 4) % 17) - 8) / 70;   // a little tone noise, cell to cell, as in a mosaic
        const s = rgbStr(Math.min(255, r * j) | 0, Math.min(255, g * j) | 0, Math.min(255, b * j) | 0);
        ctx.globalAlpha = a; ctx.fillStyle = s;
        ctx.fillRect(px - CELL / 2 + 1, py - CELL / 2 + 1, CELL - 2, CELL - 2);
        c.lastCells.push(px, py, s, a);
        if (behind) continue;
        if (hs % 9 < 5) {
          /* a mark a little lighter (or darker) than its cell: white or black from a ready atlas, at low alpha */
          const up = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255 < 0.6;
          marks.push(px, py, (hs >>> 8) % RAMP.length, up ? 0 : 1, a * (up ? 0.36 : 0.26));
        }
      }
    }
    // burst cells in flight
    for (const p of parts) {
      const age = (now - p.t0) / 1000;
      ctx.globalAlpha = Math.max(0, p.a * (p.owner ? (age < 1 ? 1 : 1 - (age - 1) * 3) : 1 - age / 1.1));
      ctx.fillStyle = p.s;
      const sz = CELL - 2 - Math.sin(Math.min(1, age / 1.1) * Math.PI) * 3;
      ctx.fillRect(p.x - sz / 2, p.y - sz / 2, sz, sz);
    }
    const A = atlas(C.dpr, CELL), S = CELL * C.dpr;
    for (let n = 0; n < marks.length; n += 5) {
      ctx.globalAlpha = marks[n + 4];
      ctx.drawImage(A, marks[n + 2] * S, marks[n + 3] * S, S, S, marks[n] - CELL / 2, marks[n + 1] - CELL / 2, CELL, CELL);
    }
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    let font = 0;
    for (let n = 0; n < glyphs.length; n += 6) {
      if (glyphs[n + 5] !== font) { font = glyphs[n + 5]; ctx.font = `600 ${font}px ui-monospace, "SF Mono", Menlo, Consolas, monospace`; }
      ctx.globalAlpha = glyphs[n + 3]; ctx.fillStyle = glyphs[n + 2];
      ctx.fillText(glyphs[n + 4], glyphs[n], glyphs[n + 1] + 0.5);
    }
    ctx.globalAlpha = 1;
  };

  const L1 = H.loop(L, (t, dt) => {
    step(dt, t);
    draw();
    if (H.idle(L) && !parts.length && !ripples.length && !pool.some((c) => c.k === 'word' || c.temp)) return false;
    if (!cfg.on && !parts.length && !ripples.length && !pool.length) return false;   // r050: animals off — the loop sleeps once the last one has gone
    return !H.calm();
  }, 30);

  /* ---------------------------------------------------------------- the person */
  L.on(hm, 'pointermove', (e) => {
    const b = stage.getBoundingClientRect(), x = (e.clientX) - b.left, y = (e.clientY) - b.top;
    if (Math.hypot(x - ptr.restX, y - ptr.restY) > 6) {
      ptr.restX = x; ptr.restY = y; ptr.restT = performance.now();
      for (const c of pool) if (c.perch && Math.hypot(c.perch.x - x, c.perch.y - y) > 40) { c.perch = null; c.perched = false; c.hurry = 1; }
    }
    if (!H.calm() && !inZone(x, y, 0)) {
      const i = Math.floor(x / CELL), j = Math.floor(y / CELL), last = trail[trail.length - 1];
      if (!last || last.i !== i || last.j !== j) { trail.push({ i, j, t0: performance.now() }); if (trail.length > 48) trail.shift(); }
    }
    ptr.x = x; ptr.y = y; ptr.on = true;
  }, { passive: true });
  L.on(hm, 'pointerleave', () => { ptr.on = false; pool.forEach((c) => { c.perch = null; c.perched = false; }); });
  L.on(hm, 'pointerdown', (e) => {
    if (e.target.closest('.hm-center, button, a, textarea, select, .z9-open')) return;
    const b = stage.getBoundingClientRect(), x = (e.clientX) - b.left, y = (e.clientY) - b.top;
    if (H.calm()) return;
    let hit = null, hd = 1e9;
    for (const c of pool) {
      const d = Math.hypot(c.x - x, c.y - y);
      if (d < c.size * CELL * 0.36 && d < hd && !c.burst) { hd = d; hit = c; }
    }
    const now = performance.now();
    const wd = pool.find((c) => c.k === 'word' && !c.burst && !c.gone);
    if (wd && Math.abs(x - wd.x) < wd.size * CELL * 0.47 && Math.abs(y - wd.y) < wd.size * CELL * 0.17) { toButterflies(wd, now); L1.wake(); return; }
    if (hit && hit.k === 'word') hit = null;
    if (hit && hit.lastCells?.length) {   // the animal breaks into its cells, which gather back
      hit.burst = now; hit.perch = null; hit.perched = false; hit.hurry = 1.6;
      const cs = hit.lastCells;
      for (let n = 0; n < cs.length; n += 4) {
        const ox = cs[n] - hit.x, oy = cs[n + 1] - hit.y, d = Math.hypot(ox, oy) || 1, sp = 160 + Math.random() * 220;
        parts.push({ owner: hit, x: cs[n], y: cs[n + 1], ox, oy, vx: (ox / d) * sp + (Math.random() - 0.5) * 80, vy: (oy / d) * sp + (Math.random() - 0.5) * 80, s: cs[n + 2], a: cs[n + 3], t0: now });
      }
    } else {
      ripples.push({ x, y, t0: now });
      for (const c of pool) {
        const dx = c.x - x, dy = c.y - y, d = Math.hypot(dx, dy);
        if (d < 240) { c.vx += (dx / (d || 1)) * 240; c.vy += (dy / (d || 1)) * 240; c.hurry = 1.2; c.perch = null; c.perched = false; }
      }
    }
    L1.wake();
  });
  H.onResize(L, stage, () => { layout(); draw(); });
  H.onTheme(L, () => { paint(); draw(); });
  paint();
  layout();
  apply(false);
  draw();
  if (!H.calm()) L1.wake();
  if (cfg.on && !wordSeen && !H.calm()) {
      const id = setTimeout(() => { if (L.alive() && !document.hidden && cfg.on && !H.typing(hm)) { spawnWord(); L1.wake(); } }, 9000 + R() * 12000);
      L.signal.addEventListener('abort', () => clearTimeout(id));
  }
  const field = $('.cmp__field', hm);
  if (field) L.on(field, 'input', () => L1.wake());

  return {
    stop: L.stop,
    set(next) {
      cfg = next;
      apply(true);
      L1.wake();
      if (H.calm()) draw();
    },
  };
}
/* ================================================================ the chooser: a popover in the corner and Settings */
function thumbs(root) {
  for (const cv of $$('canvas[data-zoo-th]', root)) {
    const k = cv.dataset.zooTh, n = 11, cs = 5, dpr = Math.min(2, devicePixelRatio || 1);
    cv.width = n * cs * dpr; cv.height = n * cs * dpr;
    const c = cv.getContext('2d');
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    const dark = ZOOSTATE.dark || document.documentElement.dataset.theme === 'dark';
    const fr = master(k, 0, dark)[k === 'butterfly' || k === 'moth' ? 0 : 2].b;
    for (let j = 0; j < n; j += 1) {
      for (let i = 0; i < n; i += 1) {
        let A = 0, r = 0, g = 0, b = 0;
        for (const [ox, oy] of TAPS) {
          const x = Math.min(M - 1, (((i + 0.5 + ox * 0.5) / n) * M) | 0), y = Math.min(M - 1, (((j + 0.5 + oy * 0.5) / n) * M) | 0);
          const o = (y * M + x) * 4, a = fr[o + 3];
          A += a; r += fr[o] * a; g += fr[o + 1] * a; b += fr[o + 2] * a;
        }
        if (A < 5 * 255 * 0.12) continue;
        c.globalAlpha = Math.min(1, 0.3 + (A / (5 * 255)) * 0.9);
        c.fillStyle = rgbStr((r / A) | 0, (g / A) | 0, (b / A) | 0);
        c.fillRect(i * cs + 0.5, j * cs + 0.5, cs - 1, cs - 1);
      }
    }
  }
}
/* r050 · one creature onto any canvas, at any cell size: the perches on other screens use it */
function sprite(ctx, cr, cs, dark, w, h, alpha = 1) {
  const out = [];
  cellsOf(cr, out, w, h, cs, dark);
  const gap = cs >= 8 ? 1 : 0.5;
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.font = `600 ${Math.round(cs * 0.95)}px ui-monospace, "SF Mono", Menlo, Consolas, monospace`;
  for (let n = 0; n < out.length; n += 8) {
    const px = out[n], py = out[n + 1], a = out[n + 6] * alpha;
    ctx.globalAlpha = a; ctx.fillStyle = rgbStr(out[n + 3], out[n + 4], out[n + 5]);
    if (out[n + 2] === 2) ctx.fillText(out[n + 7], px, py + 0.5);
    else ctx.fillRect(px - cs / 2 + gap, py - cs / 2 + gap, cs - gap * 2, cs - gap * 2);
  }
  ctx.globalAlpha = 1;
  return out.length / 8;
}

export { thumbs, SPECIES, ORDER, sprite };
