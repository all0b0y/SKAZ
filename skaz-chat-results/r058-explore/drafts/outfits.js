/* What a character can wear, drawn for these characters: flat silhouettes in tones of the character's own colour, no outlines, no shine.
   Units are those of the 300-unit box a character lives in. A hat stands on y = 0, glasses are centred between the eyes, a bow on its knot.
   Classes: a = the main tone, b = the second tone, s = the skin itself, l = the colour of the eyes; al, ll = the same as a line. */
const OUTFIT = {
  hat: {
    none: ['None'],
    ears: ['Ears', '<path class="s" d="M-80 26C-90 -14 -82 -46 -70 -48C-58 -50 -30 -24 -18 4ZM80 26C90 -14 82 -46 70 -48C58 -50 30 -24 18 4Z"/>', { sink: 14 }],
    beanie: ['Beanie', '<circle class="b" cx="0" cy="-66" r="15"/><path class="a" d="M-61 0C-66 -78 66 -78 61 0Z"/><rect class="b" x="-69" y="-15" width="138" height="27" rx="13.5"/>', { sink: 13 }],
    cap: ['Cap', '<path class="b" d="M20 -14C62 -20 106 -10 113 1C117 9 108 12 98 10C70 5 44 6 18 8Z"/><path class="a" d="M-60 8C-66 -72 58 -74 60 8Z"/><circle class="b" cx="-1" cy="-53" r="7"/>', { sink: 14, tilt: -4 }],
    top: ['Top hat', '<path class="a" d="M-42 -6L-47 -78Q-48 -88 -38 -88H38Q48 -88 47 -78L42 -6Z"/><path class="b" d="M-43.400 -27H43.400L42 -6H-42Z"/><rect class="a" x="-74" y="-9" width="148" height="18" rx="9"/>', { sink: 12, tilt: 5 }],
    wide: ['Wide hat', '<path class="a" d="M-46 -4C-50 -64 -26 -70 0 -58C26 -70 50 -64 46 -4Z"/><path class="b" d="M-47 -22H47L46 -2H-46Z"/><path class="a" d="M-108 -13C-70 4 70 4 108 -13C116 -14 116 -3 108 2C62 22 -62 22 -108 2C-116 -3 -116 -14 -108 -13Z"/>', { sink: 8 }],
    party: ['Party hat', '<path class="a" d="M-7 -92Q0 -102 7 -92L44 -2Q0 15 -44 -2Z"/><path class="b" d="M-24.500 -49L18 -65L26 -46L-34 -25Z"/><circle class="b" cx="0" cy="-97" r="13"/>', { sink: 12, tilt: 9, x: 12 }],
    crown: ['Crown', '<path class="a" d="M-56 4L-62 -46Q-62 -54 -55 -49L-32 -30L-6 -62Q0 -69 6 -62L32 -30L55 -49Q62 -54 62 -46L56 4Q0 18 -56 4Z"/><circle class="b" cx="0" cy="-17" r="8"/>', { sink: 10 }],
    grad: ['Graduate', '<path class="b" d="M-46 -26V2Q0 20 46 2V-26Z"/><path class="a" d="M-6 -65Q0 -68 6 -65L88 -36Q95 -32 88 -28L6 1Q0 3 -6 1L-88 -28Q-95 -32 -88 -36Z"/><path class="bl" d="M2 -33L70 -26V8"/><circle class="b" cx="70" cy="13" r="8"/>', { sink: 12 }],
    sprout: ['Sprout', '<path class="al" d="M0 6C0 -14 0 -22 1 -34"/><path class="a" d="M0 -30C-4 -62 -34 -72 -62 -64C-58 -38 -30 -22 0 -30Z"/><path class="b" d="M1 -32C6 -56 30 -66 54 -60C50 -36 26 -24 1 -32Z"/>', { sink: 8 }],
    antenna: ['Antenna', '<path class="al" d="M0 8C0 -20 2 -34 10 -52"/><circle class="b" cx="13" cy="-62" r="15"/>', { sink: 8 }],
    halo: ['Halo', '<ellipse class="al" cx="0" cy="-20" rx="56" ry="13"/>', { sink: -6 }],
    phones: ['Headphones', '<path class="al" d="M-101 96C-108 -34 108 -34 101 96"/><rect class="b" x="-121" y="70" width="36" height="66" rx="18"/><rect class="b" x="85" y="70" width="36" height="66" rx="18"/>', { sink: 2, wide: true }],
  },
  glasses: {
    none: ['None'],
    round: ['Round', '<circle class="ll" cx="-34" cy="0" r="27"/><circle class="ll" cx="34" cy="0" r="27"/><path class="ll" d="M-8 -5Q0 -11 8 -5"/>'],
    square: ['Square', '<rect class="ll" x="-63" y="-23" width="54" height="45" rx="13"/><rect class="ll" x="9" y="-23" width="54" height="45" rx="13"/><path class="ll" d="M-9 -7H9"/>'],
    sun: ['Dark', '<path class="l" d="M-67 -21H67Q71 -21 70 -15C68 14 56 26 38 26C20 26 11 12 7 -5Q0 -10 -7 -5C-11 12 -20 26 -38 26C-56 26 -68 14 -70 -15Q-71 -21 -67 -21Z"/>', { inverse: true }],
    goggles: ['Goggles', '<path class="a" d="M-100 -13H100V13H-100Z"/><rect class="l" x="-68" y="-31" width="136" height="62" rx="31"/>', { inverse: true, strap: true }],
    monocle: ['Monocle', '<circle class="ll" cx="33" cy="0" r="27"/><path class="ll thin" d="M56 15C68 36 62 56 54 74"/>'],
  },
  neck: {
    none: ['None'],
    bow: ['Bow', '<path class="a" d="M0 0C-16 -22 -40 -28 -48 -22C-54 -14 -54 14 -48 22C-40 28 -16 22 0 0C16 -22 40 -28 48 -22C54 -14 54 14 48 22C40 28 16 22 0 0Z"/><rect class="b" x="-11" y="-13" width="22" height="26" rx="10"/>'],
    scarf: ['Scarf', '<path class="a" d="M22 4L58 2Q62 30 58 56Q56 62 50 61L34 59Q28 58 28 52Z"/>', { band: true }],
    tie: ['Tie', '<path class="b" d="M-13 -13H13L8 8H-8Z"/><path class="a" d="M-8 8H8L19 48Q19 53 15 56L4 65Q0 68 -4 65L-15 56Q-19 53 -19 48Z"/>', { up: 14 }],
  },
  coat: { smooth: ['Smooth'], short: ['Short fur', { len: 15, n: 76 }], fluffy: ['Fluffy', { len: 30, n: 60 }] },
};
