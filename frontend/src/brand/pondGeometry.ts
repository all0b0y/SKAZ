/**
 * The mark of SKAZ, «Кто-то в пруду»: the character of Explore looks out of the pond, a butterfly on its head.
 * Shared by the app icon (`appIcon.ts`, `scripts/make-icon.mts`) and the tray icon (`scripts/make-tray-icon.mts`).
 *
 * Coordinates are those of a 1024 × 1024 plate. The water and the butterfly are drawn in cells, as in the app
 * (`paper/src/composer/zoo.js`, `pond.js`), but as fixed pictures: an icon has one frame and must stay the same
 * from build to build. A letter names a shade, a dot is an empty cell.
 */
export const CANVAS = 1024;

export interface Disc { readonly x: number; readonly y: number; readonly r: number }
export interface Cell<Shade extends string> { readonly x: number; readonly y: number; readonly size: number; readonly shade: Shade }

export const HEAD: Disc = { x: CANVAS / 2, y: 652, r: 312 };

/** Both eyes sit a little right of the middle and high: the character looks at its guest. */
export const EYES: readonly [Disc, Disc] = [
  { x: HEAD.x + 16 - 106, y: 588, r: 49 },
  { x: HEAD.x + 16 + 106, y: 588, r: 49 },
];

/** Share of a cell's pitch that is painted; the rest is the gap between cells. */
const PAINTED = 0.87;

function cells<Shade extends string>(rows: ReadonlyArray<string>, left: number, top: number, pitch: number): Array<Cell<Shade>> {
  const inset = (pitch * (1 - PAINTED)) / 2;
  return rows.flatMap((row, y) => [...row].flatMap((shade, x) => (shade === '.' ? [] : [{
    x: round(left + x * pitch + inset), y: round(top + y * pitch + inset), size: round(pitch * PAINTED), shade: shade as Shade,
  }])));
}

/** s: the surface, l: light on the waves, w: a fainter glint, d: the dark of the depth. */
export type WaterShade = 's' | 'l' | 'w' | 'd';
export const WATER_ROWS: ReadonlyArray<string> = [
  'ssssssssssssssss.sss',
  'll.w..lllllll..w.lll',
  'w..lll....w..llll..w',
  '.dw...d.lllll..w.dd.',
  'd.lllld...d..dlll.d.',
  'dd.d.ddlll.d.dd.d.dd',
];
const WATER_PITCH = CANVAS / 20;
export const WATER = { top: round(CANVAS - WATER_ROWS.length * WATER_PITCH), pitch: WATER_PITCH } as const;
export const WATER_CELLS: ReadonlyArray<Cell<WaterShade>> = cells(WATER_ROWS, 0, WATER.top, WATER.pitch);

/** k: body and wing edges, d: dark wing, m: wing, l: light spots. */
export type WingShade = 'k' | 'd' | 'm' | 'l';
export const BUTTERFLY_ROWS: ReadonlyArray<string> = [
  '.....k......k.....',
  '......k....k......',
  'kkkk...k..k...kkkk',
  'kllmkk.k..k.kkmllk',
  'klmmmdk.kk.kdmmmlk',
  'dlmmmmdkkkkdmmmmld',
  'kmlmmmmdkkdmmmmlmk',
  '.kdmmmmdkkdmmmmdk.',
  '..kkdddkkkkdddkk..',
  '...kdmmdkkdmmdk...',
  '..kmlmmdkkdmmlmk..',
  '..kmlmmdkkdmmlmk..',
  '...kmmdk..kdmmk...',
  '....kkk....kkk....',
];
export const BUTTERFLY = { x: 560, bottom: 364, pitch: 18.5 } as const;
export const BUTTERFLY_CELLS: ReadonlyArray<Cell<WingShade>> = cells(
  BUTTERFLY_ROWS, BUTTERFLY.x - 9 * BUTTERFLY.pitch, BUTTERFLY.bottom - BUTTERFLY_ROWS.length * BUTTERFLY.pitch, BUTTERFLY.pitch,
);

function round(value: number): number {
  return Math.round(value * 100) / 100;
}
