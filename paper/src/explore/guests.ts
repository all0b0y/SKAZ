import { sprite } from '../composer/zoo';
import { craneBody, craneInk } from '../shared/crane';
import { isPageHidden } from '../shared/visibility';

// SKAZ's own animals that come by while the character waits, one at a time. A butterfly or a moth sits down
// next to it until the pointer scares it off, a dragonfly flies past, a crane walks along the edge of the field.
const CELL = 3;
const spans = { butterfly: 19, moth: 17, dragonfly: 24 } as const;
type Flier = keyof typeof spans;
type Kind = Flier | 'crane';
/** Those of the owner's animals that live in the air or on land. Fish and jellyfish stay in the water. */
export const guestsOf = (zoo: ReadonlyArray<string>): Array<Kind> =>
  (['butterfly', 'dragonfly', 'moth', 'crane'] as const).filter(kind => zoo.includes(kind));

type Point = readonly [number, number];
type Curve = readonly [Point, Point, Point, Point];
type Place = { x: number; y: number; edge: number; left: number; right: number; mx: number; my: number };
type Drawing = Parameters<typeof sprite>[1];

const ease = (p: number) => p * p * (3 - 2 * p);
const mix = (a: number, b: number, p: number) => a + (b - a) * p;
const between = (a: number, b: number) => a + Math.random() * (b - a);
const clamp = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v));
function along(p: number, [a, b, c, d]: Curve): Point {
  const q = 1 - p;
  const at = (i: 0 | 1) => q ** 3 * a[i] + 3 * q * q * p * b[i] + 3 * q * p * p * c[i] + p ** 3 * d[i];
  return [at(0), at(1)];
}
function grain(n: number) {
  const x = Math.sin(n * 127.1 + 11.7) * 43_758.5453;
  return x - Math.floor(x);
}

const HIP = 18;
const SOLE = 28;
const STEP = 4;

/** A flying guest: darts along curves, hovers or sits, and leaves. */
class Wings {
  over = false;
  scared = false;
  readonly cr: Drawing;
  private t = 0;
  private p = 0;
  private sec = 1;
  private points: Curve | undefined;
  private land = false;
  private legs: Array<readonly [Point, Point, number]> = [];
  private left = 0;
  private readonly seed = Math.random() * 9;

  constructor(readonly kind: Flier, at: Place, width: number) {
    const side = Math.random() < 0.5 ? -1 : 1;
    this.cr = { k: kind, vi: Math.floor(Math.random() * 3), x: -90, y: 40, size: spans[kind], ph: 0, th: 0, vx: -side };
    const outside = (d: number) => d < 0 ? -60 : width + 60;
    if (kind === 'dragonfly') {
      const a: Point = [outside(side), between(0.25, 0.6) * at.y];
      const b: Point = [at.x + side * between(130, 190), at.y - between(10, 60)];
      const c: Point = [at.x - side * between(40, 90), at.y - between(84, 100)];
      const d: Point = [outside(-side), between(0.2, 0.7) * at.y];
      this.legs = [[a, b, 1.5], [b, c, 0.8], [c, d, 1.5]];
      this.dart();
      return;
    }
    // On the side where the pointer is not.
    const to = Math.hypot(at.mx - (at.x + side * 135), at.my - at.edge) < 120 ? -side : side;
    const spot: Point = [clamp(at.x + to * between(112, 168), at.left + 34, at.right - 34), at.edge - spans[kind] * CELL * 0.24];
    this.fly([[outside(to), between(0.1, 0.5) * at.y], [mix(outside(to), at.x, 0.5), -20], [at.x + to * 60, at.y - 120], spot], 4.2, true);
  }
  private fly(points: Curve, sec: number, land = false) { Object.assign(this, { points, sec, p: 0, land }); }
  private dart() {
    const leg = this.legs.shift();
    if (!leg) {this.over = true; return;}
    const [a, b, sec] = leg;
    this.cr.vx = b[0] - a[0];
    this.fly([a, [mix(a[0], b[0], 0.4), a[1]], [mix(a[0], b[0], 0.8), b[1]], b], sec);
  }
  get resting() {return !this.points && this.kind !== 'dragonfly';}
  spot(): readonly [number, number, number] {return [this.cr.x, this.cr.y, this.kind === 'dragonfly' ? 84 : 72];}
  get shy() {return !this.scared && !(this.points && this.p < 0.45);}
  scare(at: Place) {
    const d = this.cr.x >= at.mx ? 1 : -1;
    const { x, y } = this.cr;
    this.scared = true;
    this.cr.vx = d;
    this.legs = [];
    this.fly([[x, y], [x + d * 20, y - 90], [x + d * 150, y - 60], [x + d * between(260, 420), -70]], this.kind === 'dragonfly' ? 0.9 : 1.9);
  }
  move(dt: number, at: Place) {
    const { cr } = this;
    const quick = this.kind === 'dragonfly';
    this.t += dt;
    if (this.points) {
      this.p = Math.min(1, this.p + dt / this.sec);
      const [x, y] = along(this.scared ? this.p ** 1.25 : ease(this.p), this.points);
      const settle = this.land ? 1 - this.p ** 3 : 1;
      const flutter = settle * (quick ? 0.2 : 1);
      const nx = x + Math.sin(this.t * 5.1 + this.seed) * 9 * flutter;
      const ny = y + Math.sin(this.t * 8.3 + this.seed * 2) * 12 * flutter;
      if (dt) {cr.th += (clamp((nx - cr.x) / dt / 420, -0.45, 0.45) * settle - cr.th) * Math.min(1, dt * 6);}
      cr.x = nx;
      cr.y = ny;
      cr.ph += dt * (quick ? 7 : this.scared ? 4.6 : 2.7);
      if (this.p < 1) {return;}
      this.points = undefined;
      if (this.scared) {this.over = true;}
      else {this.left = quick ? this.legs.length ? between(0.9, 1.7) : 0 : between(28, 45);}
      return;
    }
    this.left -= dt;
    cr.th *= 0.9;
    if (quick) {
      cr.y += Math.sin(this.t * 7) * 9 * dt;
      cr.x += Math.sin(this.t * 3.1) * 8 * dt;
      cr.ph += dt * 7;
      if (this.left <= 0) {this.dart();}
    } else {
      cr.ph = 0.42 + 0.1 * Math.sin(this.t * 1.1 + this.seed) + (Math.sin(this.t * 0.5 + this.seed) > 0.9 ? 0.3 : 0);
      if (this.left <= 0) {this.scare(at);}
    }
  }
  paint(g: CanvasRenderingContext2D, dark: boolean, width: number, height: number) { sprite(g, this.cr, CELL, dark, width, height); }
}

/** The crane walks along the upper edge of the field, stops by the character, looks at it and goes on. */
class Crane {
  readonly kind = 'crane';
  over = false;
  scared = false;
  readonly resting = false;
  private readonly dir: number;
  private readonly to: number;
  private x: number;
  private stop: number | undefined;
  private state: 'gather' | 'walk' | 'melt' = 'gather';
  private t = 0;
  private walked = 0;
  private rest = 0;
  private seen = 0;
  private edge: number;

  constructor(at: Place) {
    this.dir = Math.random() < 0.5 ? -1 : 1;
    const [from, to] = this.dir > 0 ? [at.left + 20, at.right - 20] : [at.right - 20, at.left + 20];
    this.x = from;
    this.to = to;
    this.stop = at.x - this.dir * between(126, 146);
    this.edge = at.edge;
  }
  spot(): readonly [number, number, number] {return [this.x, this.edge - 45, 74];}
  get shy() {return !this.scared && this.state === 'walk';}
  scare() {this.scared = true; this.rest = 0; this.stop = undefined;}
  move(dt: number, at: Place) {
    this.t += dt;
    this.edge = at.edge;
    if (this.state === 'gather') {
      this.seen = Math.min(1, this.t / 0.8);
      if (this.seen >= 1) {this.state = 'walk';}
      return;
    }
    if (this.state === 'melt') {
      this.seen -= dt / 0.7;
      this.over = this.seen <= 0;
      return;
    }
    if (this.rest > 0) {this.rest -= dt; return;}
    const step = 34 * (this.scared ? 2.5 : 1) * dt;
    this.x += this.dir * step;
    this.walked += step;
    if (this.stop !== undefined && (this.x - this.stop) * this.dir >= 0) {
      this.stop = undefined;
      this.rest = between(2.2, 3.2);
    }
    if ((this.x - this.to) * this.dir >= 0) {this.state = 'melt';}
  }
  paint(g: CanvasRenderingContext2D, dark: boolean) {
    const ink = craneInk[dark ? 'dark' : 'light'];
    const still = this.rest > 0;
    const ph = this.walked / (STEP * 4 * CELL);
    const nod = still ? Math.sin(this.t * 2.2) > 0.55 ? 1 : 0 : ph % 0.5 < 0.25 ? 1 : 0;
    const bob = !still && ph % 0.5 > 0.38 ? 1 : 0;
    const dots: Array<[number, number, keyof typeof ink]> = [];
    const leg = (hip: number, phase: number, colour: 'g' | 'k') => {
      let fx = hip, fy = SOLE, up = 0;
      if (!still) {
        const q = phase % 1;
        if (q < 0.5) {fx = hip + STEP - q * 4 * STEP;}
        else {
          const k = (q - 0.5) * 2;
          fx = hip - STEP + ease(k) * 2 * STEP;
          up = Math.sin(k * Math.PI);
          fy = SOLE - up * 3.4;
        }
      }
      const kx = (hip + fx) / 2 - 0.6 - up * 2.6;
      const ky = (HIP + fy) / 2 - up * 0.6;
      const line = (x0: number, y0: number, x1: number, y1: number) => {
        const n = Math.max(1, Math.ceil(Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0))));
        for (let i = 0; i <= n; i++) {dots.push([Math.round(mix(x0, x1, i / n)), Math.round(mix(y0, y1, i / n)), colour]);}
      };
      line(hip, HIP, kx, ky);
      line(kx, ky, fx, fy);
      const tx = Math.round(fx), ty = Math.round(fy);
      dots.push([tx + 1, up > 0.3 ? ty + 1 : ty, 'g']);
      if (up <= 0.3) {dots.push([tx + 2, ty, 'g']);}
    };
    leg(11, ph + 0.5, 'g');
    leg(9, ph, 'k');
    for (const [x, y, mark] of craneBody) {dots.push([x + (y < 10 ? nod : 0), y + bob, mark]);}
    const ox = Math.round(this.x / CELL);
    const oy = Math.round(this.edge / CELL) - SOLE - 1;
    for (const [x, y, mark] of dots) {
      let px = ox + (this.dir > 0 ? x - 12 : 12 - x);
      let py = oy + y;
      let size = CELL - 0.4;
      if (this.seen < 1) {
        const p = clamp((this.seen - grain(x * 41 + y * 7) * 0.5) / 0.5, 0, 1);
        if (!p) {continue;}
        const k = (1 - p) ** 2;
        const turn = grain(x * 13 + y * 91 + 700) * Math.PI * 2;
        px += Math.round(Math.cos(turn) * 11 * k);
        py += Math.round(Math.sin(turn) * 11 * k - k * 5);
        size *= Math.min(1, p * 1.8);
      }
      g.fillStyle = ink[mark];
      g.fillRect(px * CELL, py * CELL, size, size);
    }
  }
}

type Options = { zoo: ReadonlyArray<string>; dark: boolean; calm: boolean };
/** Draws the guests over the start page. `face` is the character, `field` the box with the message field. */
export function mountGuests(canvas: HTMLCanvasElement, face: HTMLElement, field: () => Element | null, { zoo, dark, calm }: Options) {
  const g = canvas.getContext('2d');
  const kinds = guestsOf(zoo);
  let guest: Wings | Crane | undefined;
  let before: Kind | undefined;
  let width = 0, height = 0, frame = 0, timer = 0, spent = 0;
  let last = performance.now();
  let alive = last;
  let nextAt = last + 2200;
  const pointer = { x: -999, y: -999, dx: 0, dy: 0, at: Number.NEGATIVE_INFINITY };

  function place(): Place | undefined {
    const box = canvas.getBoundingClientRect();
    const f = face.getBoundingClientRect();
    const c = field()?.getBoundingClientRect();
    return c && { x: f.left + f.width / 2 - box.left, y: f.top + f.height / 2 - box.top, edge: c.top - box.top,
      left: c.left - box.left, right: c.right - box.left, mx: pointer.x - box.left, my: pointer.y - box.top };
  }
  function fit(at: Place) {
    const dpr = Math.min(2, devicePixelRatio || 1);
    const h = Math.ceil(at.edge + 24);
    if (canvas.clientWidth === width && h === height) {return;}
    width = canvas.clientWidth;
    height = h;
    canvas.style.height = h + 'px';
    canvas.width = width * dpr;
    canvas.height = h * dpr;
  }
  function paint() {
    if (!g) {return;}
    const dpr = Math.min(2, devicePixelRatio || 1);
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, width, height);
    guest?.paint(g, dark, width, height);
  }
  /** Is the pointer near the guest, or has it just swept past? */
  function near(at: Place) {
    if (!guest?.shy) {return false;}
    const [x, y, reach] = guest.spot();
    const { dx, dy } = pointer;
    const ax = at.mx - dx, ay = at.my - dy;
    const length = dx * dx + dy * dy;
    const k = length ? clamp(((x - ax) * dx + (y - ay) * dy) / length, 0, 1) : 0;
    return Math.hypot(ax + dx * k - x, ay + dy * k - y) < reach;
  }
  function step(dt: number) {
    const at = place();
    if (!guest || !at) {return;}
    fit(at);
    guest.move(dt, at);
    if (guest.over) {
      nextAt = performance.now() + between(9000, 17_000) + (guest.scared ? 4000 : 0);
      guest = undefined;
    }
    paint();
  }
  function arrive() {
    const at = place();
    const others = kinds.filter(kind => kind !== before);
    const kind = (others.length ? others : kinds)[Math.floor(Math.random() * (others.length || kinds.length))];
    if (!at || !kind) {return;}
    fit(at);
    before = kind;
    guest = kind === 'crane' ? new Crane(at) : new Wings(kind, at, width);
  }
  function tick(now: number) {
    frame = 0;
    spent += Math.min(0.08, (now - last) / 1000);
    last = now;
    if (guest) {
      if (spent >= (guest.resting ? 0.07 : 0.03)) {step(spent); spent = 0;}
    }
    run();
  }
  function run() {
    if (frame || timer || calm || !kinds.length || isPageHidden()) {return;}
    if (guest) {frame = requestAnimationFrame(tick); return;}
    // Nobody watches, nobody flies: a guest sets out only while the person is here.
    if (performance.now() - alive > 45_000) {return;}
    timer = window.setTimeout(() => {
      timer = 0;
      last = performance.now();
      spent = 0;
      if (last >= nextAt && !document.querySelector('.scrim')) {arrive();}
      run();
    }, Math.max(400, nextAt - performance.now()));
  }

  const abort = new AbortController();
  const { signal } = abort;
  window.addEventListener('pointermove', event => {
    const first = pointer.x === -999;
    pointer.dx = first ? 0 : event.clientX - pointer.x;
    pointer.dy = first ? 0 : event.clientY - pointer.y;
    pointer.x = event.clientX;
    pointer.y = event.clientY;
    pointer.at = alive = performance.now();
    const at = guest && place();
    if (at && near(at)) {guest?.scare(at);}
    pointer.dx = pointer.dy = 0;
    run();
  }, { passive: true, signal });
  window.addEventListener('keydown', () => { alive = performance.now(); run(); }, { signal });
  document.addEventListener('paper-visibility', run, { signal });
  document.addEventListener('visibilitychange', run, { signal });

  // At calm motion one of them sits still.
  const still = calm && kinds.find((kind): kind is Flier => kind === 'butterfly' || kind === 'moth');
  function rest() {
    const at = place();
    if (!still || !at || !g) {return;}
    fit(at);
    paint();
    sprite(g, { k: still, vi: 0, x: at.x + 140, y: at.edge - spans[still] * CELL * 0.24, size: spans[still], ph: 0.45, th: 0, vx: 1 }, CELL, dark, width, height);
  }
  const resized = new ResizeObserver(() => {
    if (calm) {rest(); return;}
    const at = place();
    if (at && guest) {fit(at); paint();}
  });
  resized.observe(canvas.parentElement ?? canvas);
  run();
  return {
    /** Where the guest is on the screen, for the character to look at. */
    look() {
      if (!guest) {return undefined;}
      const box = canvas.getBoundingClientRect();
      const [x, y] = guest.spot();
      return { x: box.left + x, y: box.top + y };
    },
    remove() {
      abort.abort();
      resized.disconnect();
      cancelAnimationFrame(frame);
      clearTimeout(timer);
    },
  };
}
