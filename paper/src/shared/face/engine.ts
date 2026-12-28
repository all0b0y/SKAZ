import { isPageHidden } from '../visibility';
import { angles, eyeColour, eyeSizes, outline, POINTS, profileOf, rgb, tint } from './looks';
import type { FaceLook, Mood, Rgb } from './looks';

const TAU = Math.PI * 2;
const svgNs = 'http://www.w3.org/2000/svg';
/** Below this a character is an icon: fewer details, slower frames, and it moves only when asked to. */
const SMALL = 34;
/** Nobody touched the window for this long: the characters stop too. */
const AWAKE = 45_000;
const ICON_AWAKE = 8000;

function add(name: 'svg' | 'g' | 'path', parent: Element) {
  const node = document.createElementNS(svgNs, name);
  parent.append(node);
  return node;
}

// SKAZ's own cells, the squares of its wordmark. A character gathers from them, trails them while it
// searches and throws some off when papers arrive.
const CELL = 12;
const snap = (v: number) => Math.round(v / CELL) * CELL;
const square = (x: number, y: number, s: number) => s > 0.6
  ? `M${(x - s / 2).toFixed(1)} ${(y - s / 2).toFixed(1)}h${s.toFixed(1)}v${s.toFixed(1)}h${(-s).toFixed(1)}z` : '';
function chance(n: number) {
  const s = Math.sin(n * 127.1 + 11.7) * 43_758.5453;
  return s - Math.floor(s);
}
/** The shadow on the ground thins out to the sides like the rest of SKAZ's dither. */
function ground(half: number) {
  let d = '';
  for (let row = 0; row < 2; row++) {
    for (let x = -96; x <= 96; x += CELL) {
      const far = Math.abs(x) / half;
      if (far < 1 && chance(x * 3 + row * 71 + 5) > far * far * 1.05 + row * 0.28) {d += square(x, 122 + row * CELL, 10);}
    }
  }
  return d;
}

type Cell = { x: number; y: number; dx: number; dy: number; extra: number };
type Effect = { kind: 'gather' | 'burst'; at: number; cells: Array<Cell> };
type Body = { x: number; y: number; tilt: number; sx: number; sy: number; orbit: number };
type Look2 = { rx: number; ry: number; gap: number; x: number; y: number; lift: number };
type Pose = Body & { wobble: number; lobes: number; speed: number; gx: number; gy: number; open: number; smile: boolean; lift: number };

export interface FaceState { look: FaceLook; mood: Mood; dark: boolean; calm: boolean }
export interface FaceOptions { size: number; live?: boolean; born?: boolean }

const pointer = { x: -1, y: -1, at: Number.NEGATIVE_INFINITY };
let touched = Number.NEGATIVE_INFINITY;
/** Something else to look at, when the pointer has been still for a moment. */
let attraction: (() => { x: number; y: number } | undefined) | undefined;
export function setAttraction(look: typeof attraction) {
  attraction = look;
  return () => { if (attraction === look) {attraction = undefined;} };
}

const faces = new Set<Face>();
let frame = 0;
let timer = 0;
let last = 0;

function run() {
  if (frame || !faces.size || isPageHidden()) {return;}
  const now = performance.now();
  let icons = false;
  for (const face of faces) {
    const need = face.needs(now);
    if (need === 'frames') {
      clearTimeout(timer);
      timer = 0;
      frame = requestAnimationFrame(tick);
      return;
    }
    icons ||= need === 'steps';
  }
  // An icon blinks once in a few seconds. A handful of steps a second is enough for that.
  if (icons && !timer) {
    timer = window.setTimeout(() => { timer = 0; tick(performance.now()); }, 90);
  }
}
function tick(now: number) {
  frame = 0;
  const dt = Math.min(0.09, (now - last) / 1000);
  last = now;
  for (const face of faces) {
    if (face.needs(now)) {face.paint(now, dt);}
  }
  run();
}
function wake() { touched = performance.now(); run(); }
let listening = false;
function listen() {
  if (listening) {return;}
  listening = true;
  window.addEventListener('pointermove', event => {
    pointer.x = event.clientX;
    pointer.y = event.clientY;
    pointer.at = performance.now();
    wake();
  }, { passive: true });
  window.addEventListener('keydown', wake);
  document.addEventListener('visibilitychange', run);
  document.addEventListener('paper-visibility', run);
}

class Face {
  private svg: Element;
  private shade: Element | undefined;
  private trail: Element;
  private body: Element;
  private skin: Element;
  private eyes: Array<Element>;
  private dust: Element;
  private r: Array<number>;
  private colour: [number, number, number];
  private p: Body = { x: 0, y: 0, tilt: 0, sx: 1, sy: 1, orbit: 0 };
  private e: Look2;
  private open = 1;
  private effect: Effect | undefined;
  private since = performance.now();
  private changed = this.since;
  private painted = 0;
  private seed: number;
  private readonly small: boolean;

  constructor(host: HTMLElement, private state: FaceState, private options: FaceOptions) {
    const { size } = options;
    this.small = size < SMALL;
    host.replaceChildren();
    this.svg = add('svg', host);
    this.svg.setAttribute('viewBox', this.small ? '-120 -120 240 240' : '-150 -150 300 300');
    this.svg.setAttribute('width', String(size));
    this.svg.setAttribute('height', String(size));
    if (size >= 80) {
      this.shade = add('path', this.svg);
      this.shade.setAttribute('class', 'fc-shade');
    }
    this.trail = add('path', this.svg);
    this.body = add('g', this.svg);
    this.skin = add('path', this.body);
    this.eyes = [add('path', this.body), add('path', this.body)];
    this.dust = add('path', this.svg);
    const { look } = state;
    this.seed = (look.shape + look.color + look.eyes).split('').reduce((sum, c) => sum + c.charCodeAt(0), 0) % 97;
    this.r = [...profileOf(look.shape)];
    this.colour = [...rgb(tint(look.color, state.dark))];
    const [rx, ry, gap] = eyeSizes[look.eyes];
    this.e = { rx, ry, gap, x: 0, y: 0, lift: 0 };
    if (options.born) {this.scatter('gather');}
    this.paint(this.since, 0);
  }

  update(state: FaceState) {
    const { mood, look, dark, calm } = this.state;
    if (state.mood !== mood) {
      if (state.mood === 'happy') {this.scatter('burst', state.calm);}
      this.since = performance.now();
    } else if (state.look === look && state.dark === dark && state.calm === calm) {return;}
    this.state = state;
    this.changed = performance.now();
    if (state.calm) {this.effect = undefined; this.paint(this.changed, 0);}
    run();
  }

  /** Whether it has to be drawn now: in every frame, a few times a second, or not at all. */
  needs(now: number): 'frames' | 'steps' | undefined {
    const { calm, mood } = this.state;
    if (calm) {return undefined;}
    if (this.effect || now - this.changed < 1200) {return 'frames';}
    const busy = mood === 'search' || mood === 'think' || mood === 'pack';
    if (busy) {return this.small ? 'steps' : 'frames';}
    const quiet = now - Math.max(touched, this.small ? Number.NEGATIVE_INFINITY : this.since);
    if (this.small) {return this.options.live && quiet < ICON_AWAKE ? 'steps' : undefined;}
    return quiet < AWAKE ? 'frames' : undefined;
  }

  private radiusAt(angle: number) {
    const k = ((((angle / TAU) % 1) + 1) % 1) * POINTS;
    const i = Math.floor(k);
    const a = this.r[i % POINTS] ?? 1;
    return a + ((this.r[(i + 1) % POINTS] ?? 1) - a) * (k - i);
  }
  private scatter(kind: Effect['kind'], calm = this.state.calm) {
    if (calm || this.small) {return;}
    const cells: Array<Cell> = [];
    let n = 0;
    if (kind === 'gather') {
      for (let y = -132; y <= 132; y += CELL) {
        for (let x = -132; x <= 132; x += CELL) {
          const angle = Math.atan2(y, x);
          if (Math.hypot(x, y) > 96 * this.radiusAt(angle)) {continue;}
          const turn = angle + (chance(++n) - 0.5) * 1.6;
          const far = 50 + chance(n + 400) * 96;
          cells.push({ x, y, dx: Math.cos(turn) * far, dy: Math.sin(turn) * far, extra: chance(n + 900) * 0.34 });
        }
      }
    } else {
      for (let i = 0; i < 34; i++) {
        const angle = chance(i + 3) * TAU;
        const edge = 92 * this.radiusAt(angle);
        const speed = 70 + chance(i + 50) * 120;
        cells.push({ x: Math.cos(angle) * edge, y: Math.sin(angle) * edge, dx: Math.cos(angle) * speed,
          dy: Math.sin(angle) * speed - 70, extra: 7 + chance(i + 90) * 7 });
      }
    }
    this.effect = { kind, at: performance.now(), cells };
  }
  private drawEffect(now: number, colour: string) {
    const { effect } = this;
    if (!effect) {return;}
    const t = Math.max(0, now - effect.at) / 1000;
    const over = t > (effect.kind === 'gather' ? 1 : 0.95);
    let d = '';
    let alpha = 1;
    if (!over && effect.kind === 'gather') {
      for (const { x, y, dx, dy, extra: wait } of effect.cells) {
        const p = Math.min(1, Math.max(0, (t - wait) / 0.46));
        const k = (1 - p) ** 3;
        if (p > 0) {d += square(snap(x + dx * k), snap(y + dy * k), 10 * Math.min(1, p * 2));}
      }
      this.body.setAttribute('opacity', Math.min(1, Math.max(0, (t - 0.72) / 0.2)).toFixed(2));
      alpha = 1 - Math.max(0, (t - 0.86) / 0.12);
    } else if (!over) {
      for (const { x, y, dx, dy, extra: size } of effect.cells) {
        d += square(snap(x + dx * t), snap(y + dy * t + 150 * t * t), size * (1 - t / 0.95));
      }
    }
    if (over) {
      if (effect.kind === 'gather') {this.open = 0;}
      this.effect = undefined;
      this.body.removeAttribute('opacity');
    }
    this.dust.setAttribute('d', d);
    this.dust.setAttribute('fill', colour);
    this.dust.setAttribute('opacity', Math.max(0, alpha).toFixed(2));
  }

  private watch(P: Pose) {
    const box = this.svg.getBoundingClientRect();
    const now = performance.now();
    const guest = this.options.size >= 100 && now - pointer.at > 900 ? attraction?.() : undefined;
    const to = guest ?? (pointer.x < 0 ? undefined : pointer);
    if (!to) {return;}
    const dx = to.x - box.left - box.width / 2;
    const dy = to.y - box.top - box.height / 2;
    const far = Math.hypot(dx, dy) || 1;
    const k = Math.min(1, far / 220);
    P.gx = (dx / far) * 17 * k;
    P.gy = (dy / far) * 12 * k;
    P.x = (dx / far) * 4 * k;
  }
  /** The pose of a mood, in the picture's own 300 units. */
  private pose(now: number): Pose {
    const still = this.state.calm;
    const { mood } = this.state;
    const t = still ? 0 : (now - this.since) / 1000;
    const P: Pose = { x: 0, y: 0, tilt: 0, sx: 1, sy: 1, orbit: 0, wobble: 0.012, lobes: 3, speed: 1.1, gx: 0, gy: 0, open: 1, smile: false, lift: 0 };
    const breath = Math.sin(t * 1.7) * 0.014;
    P.sy += breath;
    P.sx -= breath * 0.7;
    switch (mood) {
      case 'listen': Object.assign(P, { tilt: 5, gy: 13, y: 4, sx: P.sx + 0.02 }); break;
      case 'think': Object.assign(P, { wobble: 0.036, speed: 3.1, gx: Math.sin(t * 1.3) * 12, gy: -15, tilt: Math.sin(t * 1.3) * 4 }); break;
      case 'search': Object.assign(P, { wobble: 0.035, speed: 4.2, lobes: 4, gx: Math.sin(t * 2.6) * 19, gy: Math.sin(t * 1.3) * 5,
        tilt: Math.sin(t * 2.6) * 6, orbit: 1 }); break;
      case 'happy': {
        const q = t % 3.4;
        const hop = q < 1.1 ? Math.abs(Math.sin((q / 1.1) * TAU)) * (1 - q / 1.4) : 0;
        P.y = -hop * 26;
        P.sy += hop * 0.07 - (q < 1.1 && hop < 0.15 ? 0.06 : 0);
        P.smile = true;
        break;
      }
      case 'sleep': Object.assign(P, { sy: 0.9 + Math.sin(t * 0.9) * 0.018, sx: 1.06, y: 10, open: 0.05, gy: 12, wobble: 0.006 }); break;
      case 'ask': Object.assign(P, { tilt: 11 + Math.sin(t * 1.6) * 2, lift: 9, gy: -4 }); break;
      case 'lost': Object.assign(P, { sy: 0.95, y: 6, open: 0.45, gx: Math.sin(t * 0.8) * 9, gy: 9, wobble: 0.008 }); break;
      case 'pack': {
        const q = Math.sin(t * 5.2) * 0.5 + 0.5;
        Object.assign(P, { sy: 0.9 - q * 0.24, sx: 1.02 + q * 0.16, y: 6 + q * 20, open: 0.3, wobble: 0.02, speed: 5 });
        break;
      }
      case 'idle':
        if (still) {break;}
        if (this.small) {
          const g = (t * 0.16 + this.seed * 0.13) % 1;
          P.gx = g > 0.56 && g < 0.7 ? 17 : g > 0.7 && g < 0.82 ? -17 : 0;
        } else {this.watch(P);}
        break;
    }
    if (!still && mood !== 'sleep' && mood !== 'happy') {
      if ((t + this.seed * 0.37) % 4.3 < 0.15) {P.open *= 0.08;}
    }
    return P;
  }

  paint(now: number, dt: number) {
    if (this.small && dt && now - this.painted < 70) {return;}
    this.painted = now;
    const { look, dark, calm, mood } = this.state;
    const P = this.pose(now);
    const jump = calm || !dt;
    const near = jump ? 1 : 1 - Math.exp(-dt * 8);
    const slow = jump ? 1 : 1 - Math.exp(-dt * 4.2);
    const target = profileOf(look.shape);
    const paint = rgb(tint(look.color, dark));
    const t = calm ? 0 : now / 1000;
    this.r = this.r.map((r, i) => r + ((target[i] ?? 1) - r) * slow);
    this.colour = mixed(this.colour, paint, slow);
    for (const key of ['x', 'y', 'tilt', 'sx', 'sy', 'orbit'] as const) {
      this.p[key] += (P[key] - this.p[key]) * (key === 'y' && mood === 'happy' ? 1 : near);
    }
    const [rx, ry, gap] = eyeSizes[look.eyes];
    const to: Look2 = { rx, ry, gap, x: P.gx, y: P.gy, lift: P.lift };
    for (const key of ['rx', 'ry', 'gap', 'x', 'y', 'lift'] as const) {this.e[key] += (to[key] - this.e[key]) * near;}
    this.open += (P.open - this.open) * (jump ? 1 : 1 - Math.exp(-dt * 26));

    const colour = 'rgb(' + this.colour.map(Math.round).join() + ')';
    this.skin.setAttribute('d', outline(angles.map((a, i) => {
      const r = 98 * (this.r[i] ?? 1) * (1 + P.wobble * Math.sin(P.lobes * a + t * P.speed + this.seed));
      return [Math.cos(a) * r, Math.sin(a) * r] as const;
    })));
    this.skin.setAttribute('fill', colour);
    this.body.setAttribute('transform', `translate(${this.p.x.toFixed(2)} ${this.p.y.toFixed(2)}) rotate(${this.p.tilt.toFixed(2)}) scale(${this.p.sx.toFixed(3)} ${this.p.sy.toFixed(3)})`);
    this.drawEyes(P.smile);
    let tail = '';
    if (this.p.orbit > 0.03) {
      for (let i = 0, n = this.small ? 4 : 13; i < n; i++) {
        const a = t * 2.6 - i * (this.small ? 0.36 : 0.17);
        tail += square(snap(Math.cos(a) * (this.small ? 116 : 134)), snap(Math.sin(a) * (this.small ? 104 : 116)),
          (this.small ? 26 - i * 5 : 15 - i) * this.p.orbit);
      }
    }
    this.trail.setAttribute('d', tail);
    this.trail.setAttribute('fill', colour);
    this.shade?.setAttribute('d', ground(84 + this.p.y * 0.9));
    this.drawEffect(now, colour);
  }
  private drawEyes(smile: boolean) {
    const colour = eyeColour(this.colour);
    const big = this.small ? 1.35 : 1;
    this.eyes.forEach((eye, i) => {
      const x = (i ? 1 : -1) * this.e.gap * (this.small ? 1.12 : 1) + this.e.x;
      const y = -10 + this.e.y - (i ? this.e.lift : 0);
      const rx = this.e.rx * big;
      const ry = Math.max(2.6, this.e.ry * big * this.open);
      if (smile) {
        eye.setAttribute('d', `M${x - rx * 1.15} ${y + 5}Q${x} ${y - 15} ${x + rx * 1.15} ${y + 5}`);
        eye.setAttribute('fill', 'none');
        eye.setAttribute('stroke', colour);
        eye.setAttribute('stroke-width', String(7.5 * big));
        eye.setAttribute('stroke-linecap', 'round');
      } else {
        eye.setAttribute('d', `M${x - rx} ${y}A${rx} ${ry} 0 1 0 ${x + rx} ${y}A${rx} ${ry} 0 1 0 ${x - rx} ${y}Z`);
        eye.setAttribute('fill', colour);
        eye.setAttribute('stroke', 'none');
      }
    });
  }
}
function mixed(from: Rgb, to: Rgb, k: number): [number, number, number] {
  return [from[0] + (to[0] - from[0]) * k, from[1] + (to[1] - from[1]) * k, from[2] + (to[2] - from[2]) * k];
}

export function mountFace(host: HTMLElement, state: FaceState, options: FaceOptions) {
  listen();
  const face = new Face(host, state, options);
  faces.add(face);
  run();
  return {
    update: (next: FaceState) => face.update(next),
    remove() {
      faces.delete(face);
      if (!faces.size) {cancelAnimationFrame(frame); clearTimeout(timer); frame = 0; timer = 0;}
    },
  };
}
