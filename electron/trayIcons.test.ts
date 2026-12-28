import { describe, expect, it } from 'vitest';
import { inflateSync } from 'node:zlib';
import { trayIconSet } from './trayIcons';

/** Just enough of a PNG reader for the 8-bit RGBA, unfiltered images the generator writes. */
function readPng(base64: string) {
  const data = Buffer.from(base64, 'base64');
  expect(data.subarray(1, 4).toString()).toBe('PNG');
  const width = data.readUInt32BE(16);
  const height = data.readUInt32BE(20);
  expect(data[24]).toBe(8);
  expect(data[25]).toBe(6);
  const parts: Array<Buffer> = [];
  for (let at = 8; at < data.length;) {
    const length = data.readUInt32BE(at);
    if (data.subarray(at + 4, at + 8).toString() === 'IDAT') { parts.push(data.subarray(at + 8, at + 8 + length)); }
    at += 12 + length;
  }
  const raw = inflateSync(Buffer.concat(parts));
  const pixel = (x: number, y: number) => {
    const i = y * (width * 4 + 1) + 1 + x * 4;
    return [raw[i]!, raw[i + 1]!, raw[i + 2]!, raw[i + 3]!] as const;
  };
  return { width, height, pixel };
}

function pixels(image: ReturnType<typeof readPng>) {
  const out: Array<readonly [number, number, number, number]> = [];
  for (let y = 0; y < image.height; y += 1) { for (let x = 0; x < image.width; x += 1) { out.push(image.pixel(x, y)); } }
  return out;
}

describe('tray icons', () => {
  it('macOS: a template image at 18 pt + @2x, black with alpha only, so the system colours it', () => {
    const set = trayIconSet('darwin');
    expect(set.template).toBe(true);
    for (const [base64, size] of [[set.x1, 18], [set.x2, 36]] as const) {
      const image = readPng(base64);
      expect([image.width, image.height]).toEqual([size, size]);
      const all = pixels(image);
      expect(all.every(([r, g, b]) => r === 0 && g === 0 && b === 0)).toBe(true);
      expect(all.some(([, , , a]) => a === 255)).toBe(true);
      expect(all.some(([, , , a]) => a === 0)).toBe(true);
    }
  });

  it('macOS: the character of the app icon, its eyes cut out, above a line of water', () => {
    const image = readPng(trayIconSet('darwin').x2);
    const alpha = (x: number, y: number) => image.pixel(x, y)[3];
    const row = (y: number) => Array.from({ length: image.width }, (_, x) => alpha(x, y));
    /** Runs of see-through pixels strictly inside the solid part of a row. */
    const holes = (y: number) => {
      const solid = row(y).map((a) => a > 128);
      const inner = solid.slice(solid.indexOf(true), solid.lastIndexOf(true) + 1);
      return inner.filter((on, i) => !on && inner[i - 1]).length;
    };
    const rows = Array.from({ length: image.height }, (_, y) => y);
    const eyes = rows.filter((y) => y < 20 && holes(y) === 2);
    expect(eyes.length).toBeGreaterThanOrEqual(4); // about 2 pt tall
    for (const y of rows) { expect(row(y)).toEqual([...row(y)].reverse()); } // symmetrical
    const width = (y: number) => row(y).filter((a) => a > 128).length;
    const water = rows.filter((y) => y > Math.max(...eyes) && holes(y) > 0);
    expect(water.length).toBeGreaterThanOrEqual(6); // two lines of 2 pt, sharp at 1x
    expect(row(water[0]!)[0]).toBe(255); // the surface runs from edge to edge, wider than the head
    expect(Math.max(...eyes.map(width))).toBeLessThan(image.width - 4);
    // Few long dashes: a row of small squares under the face would look like the teeth of a skull.
    for (const y of water) { expect(holes(y)).toBeLessThanOrEqual(2); }
    expect(alpha(0, 0)).toBe(0);
  });

  it.each(['win32', 'linux'] as const)('%s: a 16 px + @2x plate, not a template: readable on dark and light bars', (platform) => {
    const set = trayIconSet(platform);
    expect(set.template).toBe(false);
    for (const [base64, size] of [[set.x1, 16], [set.x2, 32]] as const) {
      const image = readPng(base64);
      expect([image.width, image.height]).toEqual([size, size]);
      const middleTop = image.pixel(size >> 1, Math.round(size * 0.3));
      const middleEdge = image.pixel(1, size >> 1);
      expect(middleTop[0]).toBeGreaterThan(200); // the light character…
      expect(middleEdge[0]).toBeLessThan(80); // …on the dark plate
      expect(middleEdge[3]).toBe(255);
    }
  });
});
