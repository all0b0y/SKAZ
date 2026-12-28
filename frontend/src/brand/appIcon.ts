/**
 * The SKAZ app icon as an Icon Composer document (decision of 28 December 2026: «Кто-то в пруду»; it replaces
 * decision 38, the tree). Pure data, no I/O: `scripts/make-icon.mts` writes what this module describes into
 * `build/icon.icon` and renders it with `ictool`. Composition, back to front:
 *   - the plate: day (Default) or night (Dark);
 *   - the character's head and, over it, its eyes;
 *   - a butterfly resting on the head;
 *   - the water, see-through, so the lower part of the head shows under the surface.
 * An Icon Composer layer has a single fill, and that fill ignores the SVG's own opacity, so the cells of the
 * butterfly and the water are split by shade and each layer carries its own opacity.
 * Clear and Tinted appearances are derived by macOS from these layers (see `fill`).
 */
import { BUTTERFLY_CELLS, CANVAS, EYES, HEAD, WATER, WATER_CELLS } from './pondGeometry.ts';
import type { Cell, Disc, WaterShade, WingShade } from './pondGeometry.ts';

interface Appearance {
  /** Plate gradient, top to bottom. */
  readonly plate: readonly [string, string];
  readonly head: string;
  readonly eyes: string;
  readonly water: Readonly<{ body: string } & Record<WaterShade, string>>;
  readonly butterfly: Readonly<Record<WingShade, string>>;
}

export const APP_ICON_PALETTE: Readonly<Record<'default' | 'dark', Appearance>> = {
  default: {
    plate: ['#FFFFFB', '#DCE9EA'],
    head: '#26241F',
    eyes: '#FFFEF9',
    water: { body: '#5C9BB2', s: '#2B6680', l: '#D9ECEF', w: '#D9ECEF', d: '#2F6F89' },
    butterfly: { k: '#1C2A52', d: '#34549A', m: '#5F8BD8', l: '#B4CEF6' },
  },
  dark: {
    plate: ['#1D272D', '#0B1115'],
    head: '#F6F3EA',
    eyes: '#17202A',
    water: { body: '#2C5A6D', s: '#A9D2DE', l: '#86BACB', w: '#86BACB', d: '#143642' },
    butterfly: { k: '#4C68AC', d: '#6F90D6', m: '#9DBBF3', l: '#E6EEFF' },
  },
};

const WATER_LOOK: ReadonlyArray<{ readonly shade: WaterShade; readonly name: string; readonly opacity: number }> = [
  { shade: 's', name: 'water-surface', opacity: 0.92 },
  { shade: 'l', name: 'water-light', opacity: 0.6 },
  { shade: 'w', name: 'water-glint', opacity: 0.26 },
  { shade: 'd', name: 'water-depth', opacity: 0.42 },
];
const WING_LOOK: ReadonlyArray<{ readonly shade: WingShade; readonly name: string }> = [
  { shade: 'l', name: 'butterfly-light' },
  { shade: 'm', name: 'butterfly-wing' },
  { shade: 'd', name: 'butterfly-dark' },
  { shade: 'k', name: 'butterfly-edge' },
];
const WATER_BODY_OPACITY = 0.84;

function svg(body: string): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${CANVAS}" height="${CANVAS}" viewBox="0 0 ${CANVAS} ${CANVAS}"><g fill="#ffffff">${body}</g></svg>\n`;
}

/** Layer artwork is white; Icon Composer recolours every layer per appearance. */
const discs = (list: ReadonlyArray<Disc>) => svg(list.map(({ x, y, r }) => `<circle cx="${x}" cy="${y}" r="${r}"/>`).join(''));

function cellsSvg<Shade extends string>(all: ReadonlyArray<Cell<Shade>>, shade: Shade): string {
  return svg(all.filter((c) => c.shade === shade).map(
    ({ x, y, size }) => `<rect x="${x}" y="${y}" width="${size}" height="${size}" rx="${Math.round(size * 12) / 100}"/>`,
  ).join(''));
}

/** `#RRGGBB` → Icon Composer's `srgb:r,g,b,a`. */
export function srgb(hex: string): string {
  const channels = [1, 3, 5].map((i) => (Number.parseInt(hex.slice(i, i + 2), 16) / 255).toFixed(5));
  return `srgb:${channels.join(',')},1.00000`;
}

/**
 * Layer fill per appearance. Clear and Tinted turn the artwork monochrome by brightness, so they take the
 * night colours: the head stays the brightest shape and the eyes stay dark in it.
 */
function fill(pick: (appearance: Appearance) => string) {
  const dark = { solid: srgb(pick(APP_ICON_PALETTE.dark)) };
  return [
    { value: { solid: srgb(pick(APP_ICON_PALETTE.default)) } },
    { appearance: 'dark', value: dark },
    { appearance: 'tinted', value: dark },
  ];
}

/** File name → SVG text for `build/icon.icon/Assets`. */
export function iconAssets(): Record<string, string> {
  return Object.fromEntries([
    ...WATER_LOOK.map(({ shade, name }) => [`${name}.svg`, cellsSvg(WATER_CELLS, shade)] as const),
    ['water-body.svg', svg(`<rect x="0" y="${WATER.top}" width="${CANVAS}" height="${CANVAS - WATER.top}"/>`)] as const,
    ...WING_LOOK.map(({ shade, name }) => [`${name}.svg`, cellsSvg(BUTTERFLY_CELLS, shade)] as const),
    ['eyes.svg', discs(EYES)] as const,
    ['head.svg', discs([HEAD])] as const,
  ]);
}

function flat(name: string, opacity: number, pick: (appearance: Appearance) => string) {
  return { name, 'image-name': `${name}.svg`, glass: false, opacity, 'fill-specializations': fill(pick) };
}

function group(name: string, layers: Array<ReturnType<typeof flat>>, shadow: number, specular = false) {
  return { name, layers, shadow: { kind: 'neutral', opacity: shadow }, translucency: { enabled: false, value: 0 }, specular };
}

/** `build/icon.icon/icon.json`. Groups and layers are listed front to back. */
export function iconDocument() {
  return {
    'fill-specializations': [
      { value: { 'linear-gradient': APP_ICON_PALETTE.default.plate.map(srgb) } },
      { appearance: 'dark', value: { 'linear-gradient': APP_ICON_PALETTE.dark.plate.map(srgb) } },
    ],
    groups: [
      group('Water', [
        ...WATER_LOOK.map(({ shade, name, opacity }) => flat(name, opacity, (a) => a.water[shade])),
        flat('water-body', WATER_BODY_OPACITY, (a) => a.water.body),
      ], 0),
      group('Butterfly', WING_LOOK.map(({ shade, name }) => flat(name, 1, (a) => a.butterfly[shade])), 0.25),
      group('Eyes', [flat('eyes', 1, (a) => a.eyes)], 0),
      group('Head', [{ ...flat('head', 1, (a) => a.head), glass: true }], 0.45, true),
    ],
    'supported-platforms': { squares: 'shared' },
  };
}
