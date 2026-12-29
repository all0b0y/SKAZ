/**
 * A canvas that remembers what is on it, for tests of what the graph shows. Test code only.
 * Follows transforms, Path2D and pictures drawn from another canvas, so it does not matter how the sheet
 * is put together. Everything it reports is in CSS pixels of the visible canvas.
 */
import { vi } from 'vitest';
import { must } from './testScenes';

export interface Spot { x: number; y: number }
export interface Text { text: string; left: number; right: number; top: number; bottom: number; alpha: number; style: string }
export interface Dot extends Spot { r: number; filled: boolean; alpha: number; style: string }
export interface Stroke { points: Array<Spot>; width: number; alpha: number; style: string }
type Mark = { kind: 'text'; value: Text } | { kind: 'dot'; value: Dot } | { kind: 'line'; value: Stroke };
type Matrix = [number, number, number, number, number, number];

const multiply = (m: Matrix, n: Matrix): Matrix => [
  m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1], m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
  m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5],
];
const apply = (m: Matrix, { x, y }: Spot): Spot => ({ x: m[0] * x + m[2] * y + m[4], y: m[1] * x + m[3] * y + m[5] });
const size = (m: Matrix) => Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2]));

interface Shape { points: Array<Spot>; arc?: { x: number; y: number; r: number } }
class Outline {
  shapes: Array<Shape> = [];
  constructor(from?: Outline | string) { if (from && typeof from !== 'string') { this.addPath(from); } }
  private get last(): Shape { return this.shapes.at(-1) ?? this.begin(); }
  private begin(...points: Array<Spot>): Shape { const shape = { points }; this.shapes.push(shape); return shape; }
  addPath(path: Outline) { this.shapes.push(...path.shapes.map(shape => ({ ...shape, points: [...shape.points] }))); }
  moveTo(x: number, y: number) { this.begin({ x, y }); }
  lineTo(x: number, y: number) { this.last.points.push({ x, y }); }
  closePath() { const [first] = this.last.points; if (first && !this.last.arc) { this.last.points.push({ ...first }); this.begin({ ...first }); } }
  quadraticCurveTo(a: number, b: number, x: number, y: number) { this.bend([{ x: a, y: b }, { x, y }]); }
  bezierCurveTo(a: number, b: number, c: number, d: number, x: number, y: number) { this.bend([{ x: a, y: b }, { x: c, y: d }, { x, y }]); }
  private bend(controls: Array<Spot>) {
    const shape = this.last;
    const start = shape.points.at(-1) ?? must(controls[0]);
    if (!shape.points.length) { shape.points.push({ ...start }); }
    for (let i = 1; i <= 24; i += 1) {
      let points = [start, ...controls];
      while (points.length > 1) { points = points.slice(1).map((b, j) => { const a = must(points[j]); return { x: a.x + (b.x - a.x) * i / 24, y: a.y + (b.y - a.y) * i / 24 }; }); }
      shape.points.push(must(points[0]));
    }
  }
  arc(x: number, y: number, r: number, from: number, to: number) {
    if (Math.abs(to - from) >= Math.PI * 2 - 0.01) { this.shapes.push({ points: [], arc: { x, y, r } }); return; }
    for (let i = 0; i <= 12; i += 1) { const a = from + (to - from) * i / 12; this.lineTo(x + Math.cos(a) * r, y + Math.sin(a) * r); }
  }
  ellipse(x: number, y: number, rx: number, ry: number, _turn: number, from: number, to: number) { this.arc(x, y, (rx + ry) / 2, from, to); }
  arcTo(a: number, b: number, x: number, y: number) { this.quadraticCurveTo(a, b, x, y); }
  rect(x: number, y: number, w: number, h: number) { this.begin({ x, y }, { x: x + w, y }, { x: x + w, y: y + h }, { x, y: y + h }, { x, y }); }
  roundRect(x: number, y: number, w: number, h: number) { this.rect(x, y, w, h); }
}

const fontSize = (font: string) => Number(/([\d.]+)px/.exec(font)?.[1] ?? 10);
const wide = (text: string, font: string) => text.length * fontSize(font) * 0.56;

class Paint extends Outline {
  marks: Array<Mark> = [];
  globalAlpha = 1; fillStyle = '#000'; strokeStyle = '#000'; lineWidth = 1; font = '10px sans-serif'; textAlign = 'start'; textBaseline = 'alphabetic';
  lineCap = 'butt'; lineJoin = 'miter'; miterLimit = 10; lineDashOffset = 0; globalCompositeOperation = 'source-over'; imageSmoothingEnabled = true;
  private dash: Array<number> = [];
  private matrix: Matrix = [1, 0, 0, 1, 0, 0];
  private stack: Array<ReturnType<Paint['state']>> = [];
  constructor(readonly canvas: HTMLCanvasElement) { super(); }
  private state() {
    const { globalAlpha, fillStyle, strokeStyle, lineWidth, font, textAlign, textBaseline, lineCap, lineJoin, lineDashOffset, dash, matrix } = this;
    return { globalAlpha, fillStyle, strokeStyle, lineWidth, font, textAlign, textBaseline, lineCap, lineJoin, lineDashOffset, dash, matrix };
  }
  reset() { Object.assign(this, new Paint(this.canvas).state()); this.marks = []; this.stack = []; this.shapes = []; }
  save() { this.stack.push(this.state()); }
  restore() { Object.assign(this, this.stack.pop()); }
  beginPath() { this.shapes = []; }
  setTransform(a: number | DOMMatrix2DInit = 1, b = 0, c = 0, d = 1, e = 0, f = 0) {
    this.matrix = typeof a === 'number' ? [a, b, c, d, e, f] : [a.a ?? 1, a.b ?? 0, a.c ?? 0, a.d ?? 1, a.e ?? 0, a.f ?? 0];
  }
  resetTransform() { this.setTransform(); }
  getTransform() { const [a, b, c, d, e, f] = this.matrix; return { a, b, c, d, e, f }; }
  transform(...m: Matrix) { this.matrix = multiply(this.matrix, m); }
  translate(x: number, y: number) { this.transform(1, 0, 0, 1, x, y); }
  scale(x: number, y: number) { this.transform(x, 0, 0, y, 0, 0); }
  rotate(a: number) { this.transform(Math.cos(a), Math.sin(a), -Math.sin(a), Math.cos(a), 0, 0); }
  setLineDash(dash: Array<number>) { this.dash = [...dash]; }
  getLineDash() { return [...this.dash]; }
  clip() { /* nothing in the graph depends on it */ }
  isPointInPath() { return false; }
  isPointInStroke() { return false; }
  createLinearGradient() { return { addColorStop() { /* colours are compared by name only */ } }; }
  createRadialGradient() { return this.createLinearGradient(); }
  createPattern() { return null; }
  /** Wipes the marks when it covers the whole canvas, as `clearRect` before a frame does. */
  private wipe(x: number, y: number, w: number, h: number) {
    const a = apply(this.matrix, { x, y }), b = apply(this.matrix, { x: x + w, y: y + h });
    const whole = Math.min(a.x, b.x) <= 1 && Math.min(a.y, b.y) <= 1 && Math.max(a.x, b.x) >= this.canvas.width - 1 && Math.max(a.y, b.y) >= this.canvas.height - 1;
    if (whole) { this.marks = []; }
  }
  clearRect(x: number, y: number, w: number, h: number) { this.wipe(x, y, w, h); }
  fillRect(x: number, y: number, w: number, h: number) { if (this.globalAlpha === 1) { this.wipe(x, y, w, h); } }
  strokeRect() { /* a frame around something is neither a page nor a line */ }
  fill(path?: Outline | string) { this.ink(path && typeof path !== 'string' ? path : this, true); }
  stroke(path?: Outline) { this.ink(path ?? this, false); }
  private ink({ shapes }: Outline, filled: boolean) {
    const { matrix, globalAlpha: alpha, lineWidth, fillStyle, strokeStyle } = this;
    if (alpha <= 0.01) { return; }
    const style = filled ? fillStyle : strokeStyle;
    for (const { points, arc } of shapes) {
      if (arc) { this.marks.push({ kind: 'dot', value: { ...apply(matrix, arc), r: arc.r * size(matrix), filled, alpha, style } }); }
      else if (!filled && points.length > 1) {
        this.marks.push({ kind: 'line', value: { points: points.map(point => apply(matrix, point)), width: lineWidth * size(matrix), alpha, style } });
      }
    }
  }
  measureText(text: string) {
    const h = fontSize(this.font), width = wide(text, this.font);
    return { width, actualBoundingBoxLeft: 0, actualBoundingBoxRight: width, actualBoundingBoxAscent: h * 0.75, actualBoundingBoxDescent: h * 0.22,
      fontBoundingBoxAscent: h * 0.95, fontBoundingBoxDescent: h * 0.25 };
  }
  strokeText() { /* the halo of a name */ }
  fillText(text: unknown, x: number, y: number) {
    const { font, textAlign, textBaseline, matrix, globalAlpha: alpha, fillStyle } = this;
    if (alpha <= 0.01 || !String(text).trim()) { return; }
    const h = fontSize(font), w = wide(String(text), font);
    const left = x - (textAlign === 'center' ? w / 2 : textAlign === 'right' || textAlign === 'end' ? w : 0);
    const top = y - (textBaseline === 'middle' ? h * 0.5 : textBaseline === 'top' || textBaseline === 'hanging' ? 0 : textBaseline === 'bottom' || textBaseline === 'ideographic' ? h : h * 0.75);
    const a = apply(matrix, { x: left, y: top }), b = apply(matrix, { x: left + w, y: top + h * 0.95 });
    this.marks.push({ kind: 'text', value: { text: String(text), left: a.x, right: b.x, top: a.y, bottom: b.y, alpha, style: fillStyle } });
  }
  drawImage(image: HTMLCanvasElement, ...box: Array<number>) {
    const source = papers.get(image);
    if (!source || !image.width || !image.height) { return; }
    const whole = [0, 0, image.width, image.height, ...box, image.width, image.height].slice(0, 6).concat(box[2] ?? image.width, box[3] ?? image.height);
    const [sx = 0, sy = 0, sw = 1, sh = 1, x = 0, y = 0, w = 1, h = 1] = box.length >= 8 ? box : whole;
    const zx = w / sw, zy = h / sh;
    const matrix = multiply(this.matrix, [zx, 0, 0, zy, x - sx * zx, y - sy * zy]);
    const scale = size(matrix), fade = this.globalAlpha;
    if (fade <= 0.01) { return; }
    for (const { kind, value } of source.marks) {
      const alpha = value.alpha * fade;
      if (kind === 'text') {
        const a = apply(matrix, { x: value.left, y: value.top }), b = apply(matrix, { x: value.right, y: value.bottom });
        this.marks.push({ kind, value: { ...value, left: a.x, top: a.y, right: b.x, bottom: b.y, alpha } });
      } else if (kind === 'dot') { this.marks.push({ kind, value: { ...value, ...apply(matrix, value), r: value.r * scale, alpha } }); }
      else { this.marks.push({ kind, value: { ...value, points: value.points.map(point => apply(matrix, point)), width: value.width * scale, alpha } }); }
    }
  }
}
let papers = new WeakMap<HTMLCanvasElement, Paint>();

/** Let every frame and timer run until nothing is left to do. */
const settle = async (ms = 4000) => { await vi.advanceTimersByTimeAsync(ms); };

/** Replace canvases, frames and timers of jsdom. `width` × `height` is the room the graph gets on screen. */
export function paper(width = 900, height = 640, ratio = 1) {
  papers = new WeakMap();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'requestAnimationFrame', 'cancelAnimationFrame', 'requestIdleCallback', 'cancelIdleCallback', 'performance', 'Date'] });
  vi.stubGlobal('Path2D', Outline);
  vi.stubGlobal('devicePixelRatio', ratio);
  let room = { width, height };
  const box = () => ({ ...room, x: 0, y: 0, left: 0, top: 0, right: room.width, bottom: room.height, toJSON: () => '' });
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(box);
  for (const [name, side] of [['clientWidth', 'width'], ['clientHeight', 'height'], ['offsetWidth', 'width'], ['offsetHeight', 'height']] as const) {
    vi.spyOn(HTMLElement.prototype, name, 'get').mockImplementation(() => room[side]);
  }
  const watching = new Map<object, () => void>();
  vi.stubGlobal('ResizeObserver', class {
    private targets = new Set<Element>();
    constructor(private readonly call: (entries: Array<object>) => void) {}
    observe(target: Element) { this.targets.add(target); watching.set(this, () => this.tell()); setTimeout(() => this.tell(), 0); }
    unobserve(target: Element) { this.targets.delete(target); }
    disconnect() { this.targets.clear(); watching.delete(this); }
    private tell() { if (this.targets.size) { this.call([...this.targets].map(target => ({ target, contentRect: box(), contentBoxSize: [{ inlineSize: room.width, blockSize: room.height }] }))); } }
  });
  const context = (canvas: HTMLCanvasElement) => {
    let paint = papers.get(canvas);
    if (!paint) {
      paint = new Paint(canvas);
      const own = paint;
      papers.set(canvas, paint);
      for (const side of ['width', 'height'] as const) {   // a new size empties a real canvas too
        let value = canvas[side];
        Object.defineProperty(canvas, side, { configurable: true, get: () => value, set: (next: number) => { value = Math.max(0, Math.trunc(next)); own.reset(); } });
      }
    }
    return paint;
  };
  const real = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'getContext');
  Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', { configurable: true, value(this: HTMLCanvasElement) { return context(this); } });
  HTMLElement.prototype.setPointerCapture = vi.fn();
  HTMLElement.prototype.releasePointerCapture = vi.fn();
  HTMLElement.prototype.hasPointerCapture = vi.fn(() => false);
  const holder = document.createElement('div');
  const canvas = document.createElement('canvas');
  holder.append(canvas);
  document.body.append(holder);

  const marks = () => {
    const list = papers.get(canvas)?.marks ?? [];
    const z = room.width / Math.max(1, canvas.width);
    return { list, z };
  };
  const pointer = (name: string, x: number, y: number, more: MouseEventInit = {}) => canvas.dispatchEvent(new MouseEvent('pointer' + name, { clientX: x, clientY: y, bubbles: true, ...more }));
  return {
    canvas, settle, pointer,
    get pending() { return vi.getTimerCount(); },
    resize(nextWidth: number, nextHeight: number) { room = { width: nextWidth, height: nextHeight }; for (const tell of Array.from(watching.values())) { tell(); } },
    click(x: number, y: number) {
      pointer('move', x, y); pointer('down', x, y); pointer('up', x, y);
      canvas.dispatchEvent(new MouseEvent('click', { clientX: x, clientY: y, bubbles: true }));
    },
    doubleClick(x: number, y: number) { canvas.dispatchEvent(new MouseEvent('dblclick', { clientX: x, clientY: y, bubbles: true })); },
    /** A pinch. With `more` two fingers or a wheel of a mouse, whose step the browser reports in `wheelDeltaY` as well. */
    wheel(x: number, y: number, deltaY: number, more: WheelEventInit & { wheelDeltaY?: number } = { ctrlKey: true }) {
      const event = new WheelEvent('wheel', { clientX: x, clientY: y, deltaY, bubbles: true, cancelable: true, ...more });
      Object.defineProperty(event, 'wheelDeltaY', { value: more.wheelDeltaY ?? deltaY * -3 });
      canvas.dispatchEvent(event);
      return event.defaultPrevented;
    },
    texts(): Array<Text> {
      const { list, z } = marks();
      return list.flatMap(({ kind, value }) => kind === 'text' ? [{ ...value, left: value.left * z, right: value.right * z, top: value.top * z, bottom: value.bottom * z }] : []);
    },
    /** Circles small enough to be a page. The plate of a number is larger. */
    dots(): Array<Dot> {
      const { list, z } = marks();
      return list.flatMap(({ kind, value }) => kind === 'dot' && value.r * z <= 10 ? [{ ...value, x: value.x * z, y: value.y * z, r: value.r * z }] : []);
    },
    lines(): Array<Stroke> {
      const { list, z } = marks();
      return list.flatMap(({ kind, value }) => kind === 'line' ? [{ ...value, width: value.width * z, points: value.points.map(point => ({ x: point.x * z, y: point.y * z })) }] : []);
    },
    close() { holder.remove(); if (real) { Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', real); } vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); },
  };
}
export type Paper = ReturnType<typeof paper>;
