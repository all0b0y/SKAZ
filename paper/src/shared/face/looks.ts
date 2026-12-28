import type { KbTopicFace } from '../../types';

export type FaceLook = KbTopicFace;
/** What a character is doing now. It never says it in words. */
export type Mood = 'idle' | 'listen' | 'think' | 'search' | 'happy' | 'ask' | 'pack' | 'lost' | 'sleep';

export const POINTS = 64;
const TAU = Math.PI * 2;
const UP = -Math.PI / 2;
export const angles = Array.from({ length: POINTS }, (_, i) => (i / POINTS) * TAU);
const apart = (a: number, b: number) => Math.abs(((a - b + Math.PI * 3) % TAU) - Math.PI);
const softMin = (a: number, b: number) => (a ** -9 + b ** -9) ** (-1 / 9);

// A character is one closed curve given by its radius at every angle, and two eyes. Morphing such a profile is
// the idea of jeremy-prt/bloub (MIT). The shapes, the moods and this code are SKAZ's own.
const radius: Record<FaceLook['shape'], (angle: number) => number> = {
  round: () => 1,
  pebble: a => 1 / Math.hypot(Math.cos(a) / 1.17, Math.sin(a) / 0.9) + 0.035 * Math.sin(a * 3 + 0.6),
  square: a => (Math.abs(Math.cos(a)) ** 4.4 + Math.abs(Math.sin(a)) ** 4.4) ** (-1 / 4.4),
  drop: a => 0.95 + 0.42 * Math.exp(-((apart(a, UP) / 0.4) ** 2)) + 0.05 * Math.sin(a),
  hill: a => softMin(1.12, Math.sin(a) > 0.01 ? 0.74 / Math.sin(a) : 60),
  clover: a => 1 + 0.15 * Math.cos(4 * a),
  flower: a => 1 + 0.075 * Math.cos(7 * (a - UP)),
  star: a => 1 + 0.14 * Math.cos(5 * (a - UP)),
};
/** Every shape covers the same area, so none of them looks bigger than another. */
function profile(shape: FaceLook['shape']) {
  const raw = angles.map(radius[shape]);
  const mean = Math.sqrt(raw.reduce((sum, r) => sum + r * r, 0) / POINTS);
  return raw.map(r => r / mean);
}
const profiles = new Map<FaceLook['shape'], Array<number>>();
export function profileOf(shape: FaceLook['shape']) {
  const known = profiles.get(shape) ?? profile(shape);
  profiles.set(shape, known);
  return known;
}

export const SHAPES = [['round', 'Round'], ['pebble', 'Pebble'], ['square', 'Square'], ['drop', 'Drop'], ['hill', 'Hill'],
  ['clover', 'Clover'], ['flower', 'Flower'], ['star', 'Star']] as const satisfies ReadonlyArray<readonly [FaceLook['shape'], string]>;
export const COLOURS = [['ink', 'Ink'], ['clay', 'Clay'], ['petrol', 'Petrol'], ['plum', 'Plum'], ['moss', 'Moss'], ['ochre', 'Ochre'],
  ['slate', 'Slate'], ['rose', 'Rose']] as const satisfies ReadonlyArray<readonly [FaceLook['color'], string]>;
export const EYES = [['dot', 'Dots'], ['tall', 'Tall'], ['wide', 'Wide'], ['big', 'Big'], ['near', 'Close']] as const satisfies
  ReadonlyArray<readonly [FaceLook['eyes'], string]>;

/** Light theme, dark theme. */
const tints: Record<FaceLook['color'], readonly [string, string]> = {
  ink: ['#2b2926', '#e9e7e1'], clay: ['#bd5f3e', '#d98261'], petrol: ['#1f757b', '#4fa5aa'], plum: ['#84487f', '#b27bad'],
  moss: ['#5d7a3c', '#8fae6b'], ochre: ['#b98420', '#d8a94c'], slate: ['#566884', '#8b9dba'], rose: ['#bd5471', '#d9819a'],
};
export const tint = (color: FaceLook['color'], dark: boolean) => tints[color][dark ? 1 : 0];
/** Half width, half height, distance from the middle. */
export const eyeSizes: Record<FaceLook['eyes'], readonly [number, number, number]> = {
  dot: [10.5, 10.5, 31], tall: [8.5, 16, 28], wide: [13.5, 9, 34], big: [16, 17, 33], near: [9.5, 13, 19],
};

export type Rgb = readonly [number, number, number];
export function rgb(hex: string): Rgb {
  const at = (i: number) => Number.parseInt(hex.slice(i, i + 2), 16);
  return [at(1), at(3), at(5)];
}
export const eyeColour = ([r, g, b]: Rgb) => (r * 0.299 + g * 0.587 + b * 0.114) / 255 > 0.62 ? '#1c1c1a' : '#fffefb';

/** A smooth closed line through the points. */
export function outline(points: ReadonlyArray<readonly [number, number]>) {
  const n = points.length;
  const middle = (i: number) => {
    const [ax, ay] = points[i % n] ?? [0, 0];
    const [bx, by] = points[(i + 1) % n] ?? [0, 0];
    return ((ax + bx) / 2).toFixed(1) + ' ' + ((ay + by) / 2).toFixed(1);
  };
  let d = 'M' + middle(0);
  for (let i = 1; i <= n; i++) {
    const [x, y] = points[i % n] ?? [0, 0];
    d += 'Q' + x.toFixed(1) + ' ' + y.toFixed(1) + ' ' + middle(i);
  }
  return d + 'Z';
}

const isLook = (value: unknown): value is FaceLook => !!value && typeof value === 'object' &&
  'shape' in value && SHAPES.some(([id]) => id === value.shape) &&
  'color' in value && COLOURS.some(([id]) => id === value.color) &&
  'eyes' in value && EYES.some(([id]) => id === value.eyes);

// The main character is how this app looks to its owner, like the theme, so it is kept with it.
const storageKey = 'paper.exploreFace';
const first: FaceLook = { shape: 'round', color: 'ink', eyes: 'dot' };
function read(): FaceLook {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(storageKey) ?? 'null');
    return isLook(saved) ? { shape: saved.shape, color: saved.color, eyes: saved.eyes } : first;
  } catch { return first; }
}
declare global { interface WindowEventMap { 'paper:face': CustomEvent<{ topicId?: string }> } }
/** Opens the look of a topic's specialist, or without a topic that of the agent. Explore shows the dialog, so it has to be open. */
export function chooseFace(topicId?: string) { window.dispatchEvent(new CustomEvent('paper:face', { detail: { topicId } })); }

let main = read();
const listeners = new Set<() => void>();
export const mainFace = {
  get: () => main,
  set(next: FaceLook) {
    main = next;
    listeners.forEach(tell => tell());
    try { localStorage.setItem(storageKey, JSON.stringify(next)); } catch { /* Kept for this window. */ }
  },
  subscribe(tell: () => void) { listeners.add(tell); return () => { listeners.delete(tell); }; },
};
