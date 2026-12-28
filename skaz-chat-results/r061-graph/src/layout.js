/* Where every page stands. One rule for every scope: an island is one level below what is chosen
   (vault -> folders, folder -> its materials or themes), pages keep their distance inside it, islands keep theirs outside. */
const GAP = 130, STEP = 58;
/* pages inside one island: links pull, everybody pushes, nobody comes closer than STEP */
function settleIsland(nodes, edges) {
  const at = new Map(nodes.map((n, i) => [n, i]));
  const P = nodes.map((n, i) => { const a = i * 2.39996, r = 34 * Math.sqrt(i + .5); return { x: Math.cos(a) * r, y: Math.sin(a) * r }; });
  const E = edges.filter(([a, b]) => at.has(a) && at.has(b)).map(([a, b]) => [P[at.get(a)], P[at.get(b)]]);
  for (let it = 0; it < 260; it++) {
    const cool = 1 - it / 300;
    for (let i = 0; i < P.length; i++) for (let j = i + 1; j < P.length; j++) {
      const a = P[i], b = P[j]; let dx = a.x - b.x, dy = a.y - b.y; const d2 = dx * dx + dy * dy + 30, d = Math.sqrt(d2);
      let f = (2400 / d2) * cool; if (d < STEP) f += (STEP - d) * .42; dx *= f / d; dy *= f / d; a.x += dx; a.y += dy; b.x -= dx; b.y -= dy;
    }
    for (const [a, b] of E) { const dx = b.x - a.x, dy = b.y - a.y, d = Math.hypot(dx, dy) || 1, f = (d - 70) * .045 * cool; a.x += dx / d * f; a.y += dy / d * f; b.x -= dx / d * f; b.y -= dy / d * f; }
    for (const p of P) { p.x *= 1 - .022 * cool; p.y *= 1 - .022 * cool; }
  }
  const cx = P.reduce((s, p) => s + p.x, 0) / P.length, cy = P.reduce((s, p) => s + p.y, 0) / P.length;
  for (const p of P) { p.x -= cx; p.y -= cy; }
  return { P, r: Math.max(46, ...P.map((p) => Math.hypot(p.x, p.y) + 40)) };
}
/* discs side by side with a gap; the more connections two have, the closer they stand */
function packDiscs(D, weight, gap, asp = 1.4) {   // asp: width / height of the sheet they have to fill
  const n = D.length; if (n === 1) { D[0].x = D[0].y = 0; return; }
  const ring = D.reduce((s, d) => s + d.r + gap / 2, 0) / (n === 2 ? 1 : 2.6), row = Math.sqrt(asp), gx = .009 / asp ** 1.1, gy = .009 * asp ** 1.1;
  D.forEach((d, i) => { const a = n === 2 ? i * Math.PI + Math.PI : -Math.PI / 2 - .5 + i / n * Math.PI * 2; d.x = Math.cos(a) * ring * row; d.y = n === 2 ? 0 : Math.sin(a) * ring / row; });
  for (let it = 0; it < 700; it++) {
    for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
      const a = D[i], b = D[j], dx = b.x - a.x, dy = b.y - a.y, d = Math.hypot(dx, dy) || 1, want = a.r + b.r + gap, w = weight(a, b);
      const f = d < want ? (d - want) * .3 : Math.min(d - want, 200) * .003 * w; a.x += dx / d * f; a.y += dy / d * f; b.x -= dx / d * f; b.y -= dy / d * f;
    }
    for (const d of D) { d.x *= 1 - gx; d.y *= 1 - gy; }
  }
}
/* two folders or two vaults: side by side or one above the other, whichever lets the sheet show them larger */
function shelf(groups, gap, asp) {
  const B = groups.map((g) => { const x0 = Math.min(...g.map((s) => s.x - s.r)), x1 = Math.max(...g.map((s) => s.x + s.r)), y0 = Math.min(...g.map((s) => s.y - s.r)), y1 = Math.max(...g.map((s) => s.y + s.r)); return { g, w: x1 - x0, h: y1 - y0, cx: (x0 + x1) / 2, cy: (y0 + y1) / 2 }; });
  const sum = (k) => B.reduce((t, b) => t + b[k], 0) + gap * (B.length - 1), top = (k) => Math.max(...B.map((b) => b[k])), across = Math.min(asp / sum('w'), 1 / top('h')) >= Math.min(asp / top('w'), 1 / sum('h'));
  let at = 0; for (const b of B) { const half = (across ? b.w : b.h) / 2; at += half; for (const s of b.g) { s.x += (across ? at : 0) - b.cx; s.y += (across ? 0 : at) - b.cy; } at += half + gap; }
}
/* turn an island so that its connected pages face the islands they are connected to */
function turnIslands(isl, cross) {
  for (let pass = 0; pass < 2; pass++) for (const s of isl) {
    const mine = cross.filter(([a, b]) => (a.isl === s) !== (b.isl === s)).map(([a, b]) => (a.isl === s ? [a, b] : [b, a])); if (!mine.length) continue;
    let best = Infinity, pick = [1, 0, 1];
    for (let m = 1; m >= -1; m -= 2) for (let k = 0; k < 24; k++) {
      const c = Math.cos(k * Math.PI / 12), q = Math.sin(k * Math.PI / 12);
      const cost = mine.reduce((sum, [a, b]) => { const lx = a.lx * m, x = s.x + lx * c - a.ly * q, y = s.y + lx * q + a.ly * c; return sum + Math.hypot(x - b.tx, y - b.ty); }, 0);
      if (cost < best) { best = cost; pick = [c, q, m]; }
    }
    const [c, q, m] = pick;
    for (const n of s.nodes) { const lx = n.lx * m, ly = n.ly; n.lx = lx * c - ly * q; n.ly = lx * q + ly * c; n.tx = s.x + n.lx; n.ty = s.y + n.ly; }
  }
}
/* isl: [{ id, name, vault, nodes }]; bridges: pages that belong to several islands and stand between them */
function layoutGraph({ isl, bridges, edges, cross, asp = 1.4 }) {
  const wide = 1.2; asp /= wide;
  for (const s of isl) { const { P, r } = settleIsland(s.nodes, edges); s.r = r; s.nodes.forEach((n, i) => { n.lx = P[i].x; n.ly = P[i].y; n.isl = s; }); }
  const count = new Map(), key = (a, b) => [a.id, b.id].sort().join('|'), add = (a, b, w) => { if (a && b && a !== b) count.set(key(a, b), (count.get(key(a, b)) || 0) + w); };
  for (const [a, b] of cross) add(a.isl, b.isl, 1);
  for (const n of bridges) for (const a of n.isls) for (const b of n.isls) if (a.id < b.id) add(a, b, 1.5);
  const w = (a, b) => 1 + (count.get(key(a, b)) || 0) * 1.6, vaults = [...new Set(isl.map((s) => s.vault))];
  if (isl.length === 2) { isl.forEach((s) => { s.x = s.y = 0; }); shelf(isl.map((s) => [s]), GAP, asp); }
  else if (vaults.length < 2) packDiscs(isl, w, GAP, asp);
  else {
    const own = vaults.map((v) => isl.filter((s) => s.vault === v)); own.forEach((g) => packDiscs(g, w, GAP * .8, clamp(asp * 1.6, .9, 1.8)));
    shelf(own, GAP * 1.7, asp);
    for (const g of own) {   // mirror a vault when that brings its connected folders closer to the other one
      const cx = (Math.min(...g.map((s) => s.x - s.r)) + Math.max(...g.map((s) => s.x + s.r))) / 2, cy = (Math.min(...g.map((s) => s.y - s.r)) + Math.max(...g.map((s) => s.y + s.r))) / 2, was = g.map((s) => [s.x - cx, s.y - cy]);
      const put = ([fx, fy]) => g.forEach((s, i) => { s.x = cx + was[i][0] * fx; s.y = cy + was[i][1] * fy; }), cost = () => cross.reduce((t, [a, b]) => (a.isl.vault === b.isl.vault ? t : t + Math.hypot(a.isl.x - b.isl.x, a.isl.y - b.isl.y)), 0);
      let best = Infinity, pick = [1, 1]; for (const f of [[1, 1], [-1, 1], [1, -1], [-1, -1]]) { put(f); const c = cost(); if (c < best - 1) { best = c; pick = f; } } put(pick);
    }
  }
  for (const s of isl) for (const n of s.nodes) { n.tx = s.x + n.lx; n.ty = s.y + n.ly; }
  turnIslands(isl, cross);
  const same = new Map();
  for (const n of bridges) {
    const [a, b] = n.isls, dx = b.x - a.x, dy = b.y - a.y, d = Math.hypot(dx, dy) || 1, at = (a.r + (d - a.r - b.r) / 2) / d, k = key(a, b), i = same.get(k) || 0; same.set(k, i + 1);
    const off = (i % 2 ? -1 : 1) * Math.ceil(i / 2) * STEP; n.tx = a.x + dx * at - dy / d * off; n.ty = a.y + dy * at + dx / d * off; n.isl = null;
  }
  for (let it = 0; it < 120; it++) for (const n of bridges) {
    for (const s of isl) { const dx = n.tx - s.x, dy = n.ty - s.y, d = Math.hypot(dx, dy) || 1, want = s.r + 34; if (d < want) { n.tx += dx / d * (want - d) * .5; n.ty += dy / d * (want - d) * .5; } }
    for (const o of bridges) if (o !== n) { const dx = n.tx - o.tx, dy = n.ty - o.ty, d = Math.hypot(dx, dy) || 1; if (d < STEP) { n.tx += dx / d * (STEP - d) * .5; n.ty += dy / d * (STEP - d) * .5 + .01; } }
  }
  for (const s of isl) { s.x *= wide; for (const n of s.nodes) n.tx *= wide; } for (const n of bridges) n.tx *= wide;   // names are wide, so is the sheet
}
/* outline of an island: a convex hull pushed outwards, drawn round */
function hullOf(pts, pad) {
  const q = [], K = 10; for (const p of pts) for (let i = 0; i < K; i++) { const a = i / K * Math.PI * 2; q.push([p.x + Math.cos(a) * pad, p.y + Math.sin(a) * pad]); }
  q.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const half = (list) => { const h = []; for (const p of list) { while (h.length > 1 && (h.at(-1)[0] - h.at(-2)[0]) * (p[1] - h.at(-2)[1]) - (h.at(-1)[1] - h.at(-2)[1]) * (p[0] - h.at(-2)[0]) <= 0) h.pop(); h.push(p); } h.pop(); return h; };
  return [...half(q), ...half([...q].reverse())];
}
