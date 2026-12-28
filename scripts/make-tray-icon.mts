#!/usr/bin/env node
/**
 * Build the tray icons from the mark of the app icon and write them into electron/trayIcons.ts.
 * They live in the main bundle as base64, so they need no packaging rule and can't go missing from the app.
 *
 *   macOS            18 pt + @2x template: black with alpha, the system colours it for the menu bar.
 *   Windows, Linux   16 px + @2x: the light character on the night plate, readable on dark and light bars alike.
 *
 * The butterfly is left out: at this size it would be a smudge. The face and the water are redrawn on a grid of
 * whole points, so their edges stay sharp at 1x.
 *
 * Usage: node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON scripts/make-tray-icon.mts [--previews <dir>]
 * Plain Node and no other tools, so it also runs on Windows.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { deflateSync } from 'node:zlib';
import { APP_ICON_PALETTE } from '../frontend/src/brand/appIcon.ts';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const OUT = path.join(REPO_ROOT, 'electron', 'trayIcons.ts');

type Rgb = readonly [number, number, number];

type Span = readonly [from: number, to: number];

/** The mark in points: a head half out of the water, two eyes, and dashes of water under it. */
interface Mark {
  readonly head: { readonly x: number; readonly y: number; readonly r: number; readonly bottom: number };
  readonly eyes: { readonly dx: number; readonly y: number; readonly r: number };
  /** Long dashes, not single cells: a row of squares right under a head with two eyes reads as teeth. */
  readonly water: { readonly height: number; readonly rows: ReadonlyArray<{ readonly y: number; readonly dashes: ReadonlyArray<Span> }> };
}

const TEMPLATE_MARK: Mark = {
  head: { x: 9, y: 9, r: 7.5, bottom: 11 },
  eyes: { dx: 3, y: 7, r: 1.2 },
  water: { height: 2, rows: [{ y: 12, dashes: [[0, 3], [4, 14], [15, 18]] }, { y: 15, dashes: [[3, 8], [10, 15]] }] },
};
const PLATE_MARK: Mark = {
  head: { x: 8, y: 7.5, r: 5, bottom: 9 },
  eyes: { dx: 2, y: 6, r: 1.1 },
  water: { height: 1, rows: [{ y: 10, dashes: [[2, 4], [5, 11], [12, 14]] }, { y: 12, dashes: [[4, 7], [9, 12]] }] },
};

/** The mark's test in the pixels of a canvas `scale` times larger than its points. */
function markAt({ head, eyes, water }: Mark, scale: number) {
  return (px: number, py: number): boolean => {
    const x = px / scale;
    const y = py / scale;
    if (y < head.bottom) {
      const dx = Math.abs(x - head.x);
      return dx ** 2 + (y - head.y) ** 2 <= head.r ** 2 && (dx - eyes.dx) ** 2 + (y - eyes.y) ** 2 > eyes.r ** 2;
    }
    return water.rows.some((row) => y >= row.y && y < row.y + water.height && row.dashes.some(([from, to]) => x >= from && x < to));
  };
}

const SAMPLES = 8;

/** Covered share (0..1) of a pixel by a test given in pixel coordinates. */
function coverage(px: number, py: number, inside: (x: number, y: number) => boolean): number {
  let hits = 0;
  for (let sy = 0; sy < SAMPLES; sy += 1) {
    for (let sx = 0; sx < SAMPLES; sx += 1) {
      if (inside(px + (sx + 0.5) / SAMPLES, py + (sy + 0.5) / SAMPLES)) { hits += 1; }
    }
  }
  return hits / SAMPLES ** 2;
}

function crc32(data: Buffer): number {
  let crc = 0xff_ff_ff_ff;
  for (const byte of data) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) { crc = crc & 1 ? (crc >>> 1) ^ 0xed_b8_83_20 : crc >>> 1; }
  }
  return (crc ^ 0xff_ff_ff_ff) >>> 0;
}

function chunk(type: string, body: Buffer): Buffer {
  const head = Buffer.alloc(4);
  head.writeUInt32BE(body.length);
  const tagged = Buffer.concat([Buffer.from(type, 'latin1'), body]);
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(crc32(tagged));
  return Buffer.concat([head, tagged, tail]);
}

function png(size: number, pixel: (x: number, y: number) => readonly [number, number, number, number]): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // 8 bits per channel
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0, at = 0; y < size; y += 1) {
    raw[at++] = 0; // no filter
    for (let x = 0; x < size; x += 1) { for (const value of pixel(x, y)) { raw[at++] = value; } }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0)),
  ]);
}

function template(size: number): Buffer {
  const mark = markAt(TEMPLATE_MARK, size / 18);
  return png(size, (x, y) => [0, 0, 0, Math.round(coverage(x, y, mark) * 255)]);
}

function rgb(hex: string): Rgb {
  return [Number.parseInt(hex.slice(1, 3), 16), Number.parseInt(hex.slice(3, 5), 16), Number.parseInt(hex.slice(5, 7), 16)];
}

function plate(size: number): Buffer {
  const { plate: [, ground], head } = APP_ICON_PALETTE.dark;
  const back = rgb(ground);
  const front = rgb(head);
  const radius = size * 0.22;
  const mark = markAt(PLATE_MARK, size / 16);
  const inPlate = (x: number, y: number) => {
    const dx = Math.max(radius - x, x - (size - radius), 0);
    const dy = Math.max(radius - y, y - (size - radius), 0);
    return dx ** 2 + dy ** 2 <= radius ** 2;
  };
  return png(size, (x, y) => {
    const t = coverage(x, y, mark);
    const mix = (a: number, b: number) => Math.round(a + (b - a) * t);
    return [mix(back[0], front[0]), mix(back[1], front[1]), mix(back[2], front[2]), Math.round(coverage(x, y, inPlate) * 255)];
  });
}

const images = { template: template(18), template2x: template(36), plate: plate(16), plate2x: plate(32) };

const source = `// Generated by scripts/make-tray-icon.mts from the mark of the app icon. Do not edit by hand.

export interface TrayIconSet {
  /** macOS colours a template image itself for the menu bar's appearance. */
  template: boolean;
  /** Base64 PNG at 1x. */
  x1: string;
  /** Base64 PNG at 2x. */
  x2: string;
}

const TEMPLATE_X1 = '${images.template.toString('base64')}';
const TEMPLATE_X2 = '${images.template2x.toString('base64')}';
const PLATE_X1 = '${images.plate.toString('base64')}';
const PLATE_X2 = '${images.plate2x.toString('base64')}';

export function trayIconSet(platform: NodeJS.Platform): TrayIconSet {
  return platform === 'darwin'
    ? { template: true, x1: TEMPLATE_X1, x2: TEMPLATE_X2 }
    : { template: false, x1: PLATE_X1, x2: PLATE_X2 };
}
`;
writeFileSync(OUT, source);

const previewsAt = process.argv.indexOf('--previews');
if (previewsAt >= 0) {
  const dir = process.argv[previewsAt + 1];
  if (!dir) { throw new Error('--previews needs a directory'); }
  mkdirSync(dir, { recursive: true });
  for (const [name, image] of Object.entries(images)) { writeFileSync(path.join(dir, `${name}.png`), image); }
}
