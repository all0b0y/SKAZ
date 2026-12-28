// Extracted from r053-paper/src/js/fx.js, halftone/halftone.ts.
// Share the final frame as an SVG symbol across covers, without an animation
// loop, observers, or one canvas bitmap per item.
const STRIPES = [[16, 30, true], [30, 14, false], [40, 22, false], [50, 12, false], [60, 26, false], [70, 18, false]] as const;
function halftoneDots(w: number, h: number, s: number) {
  const sp = 4 * s;
  const sheets = [
    { cx: w / 2 - 26 * s, cy: h / 2 + 5 * s, w: 64 * s, h: 84 * s, a: -0.16, v: 0.1 },
    { cx: w / 2 + 26 * s, cy: h / 2 + 4 * s, w: 64 * s, h: 84 * s, a: 0.14, v: 0.12 },
    { cx: w / 2, cy: h / 2, w: 70 * s, h: 90 * s, a: 0, v: 0.12, top: true },
  ];
  const out = [], md = Math.hypot(w / 2, h / 2);
  for (let y = sp / 2, row = 0; y < h; y += sp, row++) {
    for (let x = sp / 2 + (row % 2) * (sp / 2); x < w; x += sp) {
      let tone = 0, accent = false;
      for (const sh of sheets) {
        const dx = x - sh.cx, dy = y - sh.cy;
        const u = dx * Math.cos(-sh.a) - dy * Math.sin(-sh.a), v = dx * Math.sin(-sh.a) + dy * Math.cos(-sh.a);
        const ex = sh.w / 2 - Math.abs(u), ey = sh.h / 2 - Math.abs(v);
        if (ex < 0 || ey < 0) {continue;}
        let tt = Math.min(ex, ey) < 3 * s ? 0.85 : sh.v;
        accent = false;
        if (sh.top && tt < 0.5) {
          const fromTop = v + sh.h / 2, fromLeft = u + sh.w / 2;
          for (const [ry, inset, acc] of STRIPES) {
            if (Math.abs(fromTop - ry * s) < 2.2 * s && fromLeft > 9 * s && fromLeft < sh.w - inset * s) { tt = acc ? 0.9 : 0.62; accent = acc; }
          }
        }
        tone = tt;
      }
      if (tone > 0.05) {out.push({ x, y, tone, accent, d: Math.hypot(x - w / 2, y - h / 2) / md });}
    }
  }
  return out;
}

const shapes = new Map<number, [string, string]>();
function paths(height: number) {
  let pair = shapes.get(height);
  if (!pair) {
    pair = ['', ''];
    for (const point of halftoneDots(200, height, 1)) {
      const r = Math.max(0.35, 2.1 * point.tone);
      pair[point.accent ? 1 : 0] += `M${point.x} ${point.y}m-${r} 0a${r} ${r} 0 1 0 ${2*r} 0a${r} ${r} 0 1 0 -${2*r} 0`;
    }
    shapes.set(height, pair);
  }
  return pair;
}
export function HalftoneSymbol({cover = false}: {cover?: boolean}) {
  const height = cover ? 126 : 116;
  const [ink, accent] = paths(height);
  return <svg aria-hidden="true" width="0" height="0" style={{position: 'absolute'}}>
    <symbol id={cover ? 'material-cover' : 'material-empty'} viewBox={'0 0 200 ' + height}>
      <path d={ink} fill="var(--kb-text)" opacity=".72"/>
      <path d={accent} fill="var(--kb-fx-accent)" opacity=".9"/>
    </symbol>
  </svg>;
}
export function Halftone({cover = false}: {cover?: boolean}) {
  return <svg className="fx-halftone" aria-hidden="true" width="100%" height="100%"
    style={{position: 'absolute', inset: 0, display: 'block', pointerEvents: 'none'}}>
    <use href={cover ? '#material-cover' : '#material-empty'}/>
  </svg>;
}
