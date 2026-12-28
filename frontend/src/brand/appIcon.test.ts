import { APP_ICON_PALETTE, iconAssets, iconDocument, srgb } from './appIcon';
import {
  BUTTERFLY, BUTTERFLY_CELLS, BUTTERFLY_ROWS, CANVAS, EYES, HEAD, WATER, WATER_CELLS,
} from './pondGeometry';

const doc = iconDocument();
type Layer = (typeof doc.groups)[number]['layers'][number] & { opacity?: number };
const group = (name: string) => doc.groups.find((g) => g.name === name)!;
const solid = (layer: Layer, appearance?: string) =>
  layer['fill-specializations'].find((f) => f.appearance === appearance)?.value.solid;

/** WCAG contrast of two `#RRGGBB` colours. */
function contrast(a: string, b: string): number {
  const luminance = (hex: string) => {
    const [r, g, bl] = [1, 3, 5].map((i) => {
      const c = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
      return c <= 0.040_45 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * bl!;
  };
  const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (high! + 0.05) / (low! + 0.05);
}

describe('SKAZ app icon («Кто-то в пруду»: the character looks out of the pond, a butterfly on its head)', () => {
  it('stacks water over the butterfly over the eyes over the head', () => {
    expect(doc.groups.map((g) => g.name)).toEqual(['Water', 'Butterfly', 'Eyes', 'Head']);
  });

  it('paints the plate as day by default and night in Dark', () => {
    const plate = doc['fill-specializations'];
    expect(plate.find((f) => !f.appearance)?.value['linear-gradient']).toEqual(APP_ICON_PALETTE.default.plate.map(srgb));
    expect(plate.find((f) => f.appearance === 'dark')?.value['linear-gradient']).toEqual(APP_ICON_PALETTE.dark.plate.map(srgb));
    expect(contrast(APP_ICON_PALETTE.default.plate[0], APP_ICON_PALETTE.dark.plate[0])).toBeGreaterThan(10);
  });

  it.each(['default', 'dark'] as const)('keeps the character readable at small sizes (%s)', (name) => {
    const look = APP_ICON_PALETTE[name];
    for (const plate of look.plate) { expect(contrast(look.head, plate)).toBeGreaterThan(9); }
    expect(contrast(look.eyes, look.head)).toBeGreaterThan(9);
    expect(contrast(look.head, look.water.body)).toBeGreaterThan(3);
  });

  it('sits in the water: the head is centred, mostly above the surface and partly under it', () => {
    expect(HEAD.x).toBe(CANVAS / 2);
    const top = HEAD.y - HEAD.r;
    const above = (WATER.top - top) / (2 * HEAD.r);
    expect(above).toBeGreaterThan(0.55);
    expect(above).toBeLessThan(0.8);
  });

  it('has two level eyes inside the head and above the surface, looking up at the butterfly', () => {
    const [left, right] = EYES;
    expect(left.y).toBe(right.y);
    for (const eye of EYES) {
      expect(Math.hypot(eye.x - HEAD.x, eye.y - HEAD.y) + eye.r).toBeLessThan(HEAD.r);
      expect(eye.y + eye.r).toBeLessThan(WATER.top);
      expect((2 * eye.r * 32) / CANVAS).toBeGreaterThan(2.5); // still a dot in a 32 px Dock icon
    }
    const gaze = (left.x + right.x) / 2 - HEAD.x;
    expect(Math.sign(gaze)).toBe(Math.sign(BUTTERFLY.x - HEAD.x));
  });

  it('draws a symmetrical butterfly that rests on the head and clears the edge of the plate', () => {
    for (const row of BUTTERFLY_ROWS) { expect([...row].reverse().join('')).toBe(row); }
    const xs = BUTTERFLY_CELLS.map((c) => c.x);
    const top = Math.min(...BUTTERFLY_CELLS.map((c) => c.y));
    const bottom = Math.max(...BUTTERFLY_CELLS.map((c) => c.y + c.size));
    const headAt = HEAD.y - Math.sqrt(HEAD.r ** 2 - (BUTTERFLY.x - HEAD.x) ** 2);
    expect(bottom).toBeGreaterThan(headAt);
    expect(bottom).toBeLessThan(headAt + 3 * BUTTERFLY.pitch);
    expect(top).toBeGreaterThan(CANVAS * 0.07);
    expect(Math.min(...xs)).toBeGreaterThan(CANVAS * 0.2);
    expect(Math.max(...xs)).toBeLessThan(CANVAS * 0.8);
  });

  it('puts every cell into exactly one layer of its shade', () => {
    const wings = group('Butterfly').layers.map((l) => l['image-name']);
    expect(wings).toHaveLength(new Set(BUTTERFLY_CELLS.map((c) => c.shade)).size);
    const assets = iconAssets();
    const rects = (names: Array<string>) => names.reduce((n, name) => n + (assets[name]!.match(/<rect /g) ?? []).length, 0);
    expect(rects(wings)).toBe(BUTTERFLY_CELLS.length);
    expect(new Set(WATER_CELLS.map((c) => `${c.x},${c.y}`)).size).toBe(WATER_CELLS.length);
    expect(rects(group('Water').layers.map((l) => l['image-name']))).toBe(WATER_CELLS.length + 1); // + the body of water
  });

  it('lets the part under water show through', () => {
    const body = group('Water').layers.find((l) => l.name === 'water-body') as Layer;
    expect(group('Water').layers.at(-1)!.name).toBe('water-body');
    expect(body.opacity).toBeGreaterThan(0.7);
    expect(body.opacity).toBeLessThan(0.95);
  });

  it('gives Clear and Tinted the night colours, so the head stays the brightest shape', () => {
    for (const g of doc.groups) { for (const layer of g.layers) { expect(solid(layer, 'tinted')).toBe(solid(layer, 'dark')); } }
  });

  it('ships an SVG for every layer and nothing else', () => {
    const assets = iconAssets();
    const used = doc.groups.flatMap((g) => g.layers.map((l) => l['image-name']));
    expect(Object.keys(assets).sort()).toEqual([...used].sort());
    for (const text of Object.values(assets)) {
      expect(text).toMatch(/^<svg [^>]*viewBox="0 0 1024 1024"/);
      expect(text).not.toContain('opacity'); // Icon Composer ignores it inside a filled layer
    }
  });
});
