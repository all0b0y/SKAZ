// A resting red-crowned crane. The flying sprite in the composer is a top view.
export const crane = [
  '                 rrr',
  '                wrrrk',
  '               swkkkkoooo',
  '               wkkkkooooooooo',
  '               wkk    ooo',
  '               swk',
  '                wkk',
  '                swkk',
  '                 wkk',
  '                 wkk',
  '                swkk',
  '        sssss  swwk',
  '      sswwwwwsswwkk',
  '     swwwwwwwwwwwk',
  '    gwwwwwwwwwwwws',
  '   kgswwwwwwwwwss',
  '  kkggsswwwwsssg',
  ' kkkgkgssssssgg',
  'kkkgk  gggggg',
  'kk k    k   k',
  'k       k   k',
  '        k   k',
  '        g   g',
  '        k   k',
  '        g   g',
  '        g   g',
  '        kgg kgg',
]
export const craneInk = {
  light: {r:'#e04a3f',w:'#e4e4da',s:'#adb9c5',k:'#303647',g:'#616d7b',o:'#b37c40'},
  dark: {r:'#e04a3f',w:'#f6f3e8',s:'#bdc4cb',k:'#858fa1',g:'#a1abba',o:'#e9b777'},
} as const
type Mark = keyof typeof craneInk.light
const isMark = (value:string): value is Mark => value in craneInk.light
/** The bird without its legs, cell by cell: in Explore it walks on legs of its own. */
export const craneBody = crane.slice(0,20).flatMap((row,y) =>
  Array.from(row).flatMap((mark,x) => isMark(mark) && !(y === 19 && x > 3) ? [[x,y,mark] as const] : []))
