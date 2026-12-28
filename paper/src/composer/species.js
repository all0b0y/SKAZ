// The shared drawing and chooser objects from src/js/zoo49.js.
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
const SIZE_L = [['s', 'S'], ['m', 'M'], ['l', 'L'], ['xl', 'XL']];
const COUNTS = { few: 4, some: 7, many: 11 };   // r054: fewer on the sheet (was 6 / 11 / 18)
const COUNT_L = [['few', 'Few'], ['some', 'Some'], ['many', 'Many']];

const SCENE_L = [['pond', 'Pond'], ['sheet', 'Open sheet']];

export { SPECIES, ORDER, GLOW, SIZES, SIZE_L, COUNTS, COUNT_L, SCENE_L };
