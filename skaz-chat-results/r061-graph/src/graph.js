/* Graph, r061: compare folders and vaults, one connection at a time. Replaces PAGES.graph and the vault menu of r057. */
const gs = { active: 'main', by: 'src', show: { found: true, text: true, auto: false }, tab: 'new', q: '', pair: null, find: null, pairs: 24, panel: true, open: null, later: null, moved: false, hover: null, unfold: new Set() };
const vaultOf = (id) => GV.find((v) => v.id === id), GF = new Map(GV.flatMap((v) => v.folders.map((f) => [f.id, { ...f, vault: v }])));
/* pages */
const GP = new Map();
for (const v of GV) {
  for (const f of v.folders) f.src.forEach(([title, kind, list], si) => list.split(';').forEach((x, i) => { const note = x[0] === '*', [t, th] = x.replace(/^\*/, '').split('|'); GP.set(`${f.id}/${t}`, { key: `${f.id}/${t}`, t, note, f: f.id, fs: [f.id], v: v.id, src: si, srcT: title, kind, th, i, deg: 0 }); }));
  for (const [t, fs] of v.shared) GP.set(`+${v.id}/${t}`, { key: `+${v.id}/${t}`, t, note: false, f: fs[0], fs, v: v.id, src: 0, srcT: 'Several materials', kind: 'book', th: 'a', i: 0, deg: 0, shared: true });
}
/* links written in the text of the pages, and the ones that come from automatic lists (Related, In folders) */
const GTEXT = [], GAUTO = [];
{ let r = 5; const rnd = () => rand(++r); const put = (list, a, b) => { if (a !== b && !list.some(([x, y]) => (x === a && y === b) || (x === b && y === a))) list.push([a, b]); };
  for (const [fid] of GF) {
    const own = [...GP.values()].filter((p) => !p.shared && p.f === fid), by = Object.values(Object.groupBy(own, (p) => p.src));
    for (const s of by) s.forEach((p, i) => { if (i) put(GTEXT, p, s[rnd() < .55 ? 0 : i - 1]); if (i > 2 && rnd() < .3) put(GTEXT, p, s[Math.floor(rnd() * i)]); });
    for (let k = 0; k < own.length * .28; k++) put(GTEXT, own[Math.floor(rnd() * own.length)], own[Math.floor(rnd() * own.length)]);
    own.forEach((p, i) => { for (const d of [1, 2, 3]) if (rnd() < .8) put(GAUTO, p, own[(i + d * 3) % own.length]); });
    for (const p of GP.values()) if (p.shared && p.fs.includes(fid)) for (let k = 0; k < 2; k++) put(GTEXT, p, own[Math.floor(rnd() * own.length)]);
  }
  const all = [...GP.values()].filter((p) => p.v === 'main'); for (let k = 0; k < 90; k++) put(GAUTO, all[Math.floor(rnd() * all.length)], all[Math.floor(rnd() * all.length)]);
  for (const [a, b] of GTEXT) { a.deg++; b.deg++; } }
GLINKS.forEach((l, i) => { l.id = `c${i + 1}`; l.A = GP.get(l.a); l.B = GP.get(l.b); l.A.linked = l.B.linked = true; });
const gLink = (id) => GLINKS.find((l) => l.id === id);

/* ---------------------------------------------------------------- scope: what the sidebar has ticked */
function gScope(p) {
  const on = (p.in || '').split(',').filter((id) => GF.has(id)), me = vaultOf(gs.active), mine = on.filter((id) => GF.get(id).vault === me), theirs = on.filter((id) => GF.get(id).vault !== me);
  const folders = [...(mine.length ? me.folders.filter((f) => mine.includes(f.id)).map((f) => f.id) : me.folders.map((f) => f.id)), ...theirs];
  const mode = theirs.length ? 'vaults' : folders.length === 1 ? 'folder' : 'folders', vs = [...new Set(theirs.map((id) => GF.get(id).vault))];
  const nm = (id) => GF.get(id).name, side = (ids, v) => (ids.length === v.folders.length ? v.name : ids.length === 1 ? nm(ids[0]) : `${ids.length} folders of ${v.name}`);
  const title = mode === 'vaults' ? [side(folders.filter((id) => GF.get(id).vault === me), me), ...vs.map((v) => side(theirs.filter((id) => GF.get(id).vault === v), v))].join(' + ')
    : !mine.length ? me.name : folders.length < 3 ? folders.map(nm).join(' + ') : folders.length === me.folders.length ? me.name : `${folders.length} folders`;
  return { on, mine, theirs, folders, mode, title, key: `${gs.active}|${folders.join()}|${mode === 'folder' ? gs.by : ''}` };
}
const inScope = (sc, pg) => pg.fs.some((f) => sc.folders.includes(f));
/** A connection counts when it joins what is being compared: materials of one folder, folders, or vaults. */
const linkIn = (sc, l) => inScope(sc, l.A) && inScope(sc, l.B) && (sc.mode === 'folder' ? true : sc.mode === 'vaults' ? l.A.v !== l.B.v : l.A.f !== l.B.f);
const gLinks = (sc) => GLINKS.filter((l) => linkIn(sc, l) && (l.st === 'new' || l.st === 'kept'));
const gPages = (sc) => [...GP.values()].filter((p) => inScope(sc, p));
const gGo = (change, keep) => { if (!keep) { gs.pair = null; gs.moved = false; } patchRoute(change); };

/* ---------------------------------------------------------------- scene: islands, pages and lines of the open scope */
const sc0 = { key: '', isl: [], nodes: [], bridges: [], text: [], auto: [], links: [] }, cam = { x: 0, y: 0, k: 1 };
let gcv = null, gctx = null, gw = 0, gh = 0, gAnim = null, gRaf = 0;
const sheetAsp = () => clamp((gw - 112) / (gh - 156), .45, 2.4);
function buildScene(sc) {
  const pages = gPages(sc), isl = new Map(), one = sc.mode === 'folder' ? GF.get(sc.folders[0]) : null;
  const idOf = (p) => (one ? (gs.by === 'src' ? `s${p.src}` : `t${p.th}`) : p.f);
  const nameOf = (p) => (one ? (gs.by === 'src' ? p.srcT : one.themes[p.th]) : GF.get(p.f).name);
  const bridges = [], nodes = [];
  for (const p of pages) if (!p.shared) { const id = idOf(p); if (!isl.has(id)) isl.set(id, { id, name: nameOf(p), vault: p.v, nodes: [], folder: p.f }); isl.get(id).nodes.push(p); nodes.push(p); }
  const list = [...isl.values()];
  for (const p of pages) if (p.shared) {
    const at = one ? [...new Set(GTEXT.filter((e) => e.includes(p)).map(([a, b]) => (a === p ? b : a)).filter((o) => !o.shared && o.f === one.id).map((o) => isl.get(idOf(o))))] : p.fs.filter((f) => sc.folders.includes(f)).map((f) => isl.get(f));
    if (at.length > 1) { p.isls = at.slice(0, 2); bridges.push(p); nodes.push(p); } else if (at[0]) { at[0].nodes.push(p); nodes.push(p); }
  }
  const has = new Set(nodes), cut = (l) => l.filter(([a, b]) => has.has(a) && has.has(b)), text = cut(GTEXT);
  for (const s of list) for (const n of s.nodes) n.isl = s;
  const cross = [...GLINKS.filter((l) => has.has(l.A) && has.has(l.B)).map((l) => [l.A, l.B]), ...text.filter(([a, b]) => a.isl && b.isl)].filter(([a, b]) => a.isl !== b.isl);
  const was = new Set(sc0.nodes); layoutGraph({ isl: list, bridges, edges: text, cross, asp: sheetAsp() });
  Object.assign(sc0, { asp: sheetAsp(), key: sc.key, isl: list, bridges, nodes, text, auto: cut(GAUTO), mode: sc.mode });
  const fresh = !was.size || calm();
  for (const n of nodes) { if (fresh || !was.has(n)) { n.x = n.tx; n.y = n.ty; n.a = fresh ? 1 : 0; } n.sx = n.x; n.sy = n.y; n.sa = n.a; }
  return !fresh;
}
const fitBox = (pts, pad = [70, 64, 70, 58], max = 1.25) => {   // left, top, right, bottom in pixels
  const xs = pts.map((p) => p.tx ?? p.x), ys = pts.map((p) => p.ty ?? p.y), x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
  const k = clamp(Math.min((gw - pad[0] - pad[2]) / Math.max(40, x1 - x0), (gh - pad[1] - pad[3]) / Math.max(40, y1 - y0)), .16, max);
  return { k, x: pad[0] + (gw - pad[0] - pad[2]) / 2 - (x0 + x1) / 2 * k, y: pad[1] + (gh - pad[1] - pad[3]) / 2 - (y0 + y1) / 2 * k };
};
function fly(to, ms = 560) {
  const from = { ...cam }; gAnim = null;
  if (calm() || !ms) { Object.assign(cam, to); for (const n of sc0.nodes) { n.x = n.tx; n.y = n.ty; n.a = 1; } paintSoon(); return; }
  for (const n of sc0.nodes) { n.sx = n.x; n.sy = n.y; n.sa = n.a; }
  gAnim = { t0: performance.now(), ms, from, to }; paintSoon();
}
function stepAnim() {
  if (!gAnim) return; const t = clamp((performance.now() - gAnim.t0) / gAnim.ms, 0, 1), e = 1 - (1 - t) ** 3.2, mix = (a, b) => a + (b - a) * e, { from, to } = gAnim;
  // zoom and centre move together, so the picture does not swing sideways
  const k = from.k * (to.k / from.k) ** e, c0 = [(gw / 2 - from.x) / from.k, (gh / 2 - from.y) / from.k], c1 = [(gw / 2 - to.x) / to.k, (gh / 2 - to.y) / to.k]; cam.k = k; cam.x = gw / 2 - mix(c0[0], c1[0]) * k; cam.y = gh / 2 - mix(c0[1], c1[1]) * k;
  for (const n of sc0.nodes) { n.x = mix(n.sx, n.tx); n.y = mix(n.sy, n.ty); n.a = mix(n.sa ?? 1, 1); }
  if (t >= 1) gAnim = null; else paintSoon();
}
const paintSoon = () => { if (gRaf) return; let done = false; const run = () => { if (done) return; done = true; gRaf = 0; paintGraph(); }; gRaf = 1; requestAnimationFrame(run); setTimeout(run, 60); };   // a page in a hidden pane gets no frames

/* ---------------------------------------------------------------- drawing */
const FAR = .56, X = (x) => x * cam.k + cam.x, Y = (y) => y * cam.k + cam.y;
const rOf = (n) => (n.shared ? 5.6 : 3.6 + Math.min(n.deg, 8) * .42) * clamp(cam.k ** .55, .62, 1.35);
function curve(l) { const x1 = X(l.A.x), y1 = Y(l.A.y), x2 = X(l.B.x), y2 = Y(l.B.y), dx = x2 - x1, dy = y2 - y1, side = dx < 0 ? 1 : -1, b = .13 * side; return [x1, y1, (x1 + x2) / 2 - dy * b, (y1 + y2) / 2 + dx * b, x2, y2]; }
const onCurve = ([x1, y1, cx, cy, x2, y2], t) => [(1 - t) ** 2 * x1 + 2 * (1 - t) * t * cx + t * t * x2, (1 - t) ** 2 * y1 + 2 * (1 - t) * t * cy + t * t * y2];
function hullPath(c, h) { const m = (a, b) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], P = h.map(([x, y]) => [X(x), Y(y)]); c.beginPath(); const s = m(P.at(-1), P[0]); c.moveTo(...s); P.forEach((p, i) => c.quadraticCurveTo(...p, ...m(p, P[(i + 1) % P.length]))); c.closePath(); }
const inHull = (h, x, y) => { let c = false; for (let i = 0, j = h.length - 1; i < h.length; j = i++) { const [a, b] = h[i], [p, q] = h[j]; if ((b > y) !== (q > y) && x < ((p - a) * (y - b)) / (q - b) + a) c = !c; } return c; };
const widths = new Map(); document.fonts?.ready.then(() => { widths.clear(); paintSoon(); }); const wide = (t, font) => { const k = font + t; if (!widths.has(k)) { gctx.font = font; widths.set(k, gctx.measureText(t).width); } return widths.get(k); };
let hits = { bundles: [], curves: [], titles: [], labels: [] };
function visibleLinks(sc) { return gs.show.found ? gLinks(sc).filter((l) => l.A.isl !== undefined && sc0.nodes.includes(l.A) && sc0.nodes.includes(l.B)) : []; }
function paintGraph() {
  if (!gcv?.isConnected) return; stepAnim();
  const c = gctx, dpr = devicePixelRatio || 1, css = getComputedStyle(root), ink = (n) => css.getPropertyValue(`--${n}`).trim(), T = ink('text'), M = ink('muted'), MS = ink('muted-strong'), BG = ink('bg'), AC = ink('accent'), F = "'SKAZ Inter', system-ui, sans-serif";
  const sc = gScope(route.p), links = visibleLinks(sc), sel = gLink(route.p.l), page = GP.get(route.p.n), hov = gs.hover, q = gs.q.trim().toLowerCase(), far = cam.k < FAR && sc.mode !== 'folder';
  c.setTransform(dpr, 0, 0, dpr, 0, 0); c.clearRect(0, 0, gw, gh); c.lineCap = 'round'; hits = { bundles: [], curves: [], titles: [], labels: [] };
  const lit = new Set(), focusPage = hov?.node || page, focusLink = hov?.link || sel;
  if (focusLink) { lit.add(focusLink.A); lit.add(focusLink.B); for (const [a, b] of sc0.text) { if (a === focusLink.A || a === focusLink.B) lit.add(b); if (b === focusLink.A || b === focusLink.B) lit.add(a); } }
  if (focusPage) { lit.add(focusPage); for (const [a, b] of sc0.text) { if (a === focusPage) lit.add(b); if (b === focusPage) lit.add(a); } for (const l of links) { if (l.A === focusPage) lit.add(l.B); if (l.B === focusPage) lit.add(l.A); } }
  if (q) for (const n of sc0.nodes) if (n.t.toLowerCase().includes(q)) lit.add(n);
  const pair = gs.pair?.split('|'), pairOn = (l) => !pair || (pair.includes(l.A.isl?.id) && pair.includes(l.B.isl?.id)), focus = lit.size > 0 || !!q, dimN = (n) => (focus ? !lit.has(n) : pair ? !(n.isl ? pair.includes(n.isl.id) : n.isls.every((s) => pair.includes(s.id))) : false);
  /* vaults */
  const vs = [...new Set(sc0.isl.map((s) => s.vault))], vaultNames = [];
  if (vs.length > 1) for (const v of vs) {
    const own = sc0.isl.filter((s) => s.vault === v), h = hullOf([...own.flatMap((s) => s.nodes), ...sc0.bridges.filter((b) => b.v === v)], 96); hullPath(c, h); c.globalAlpha = .5; c.setLineDash([1, 6]); c.lineWidth = 1.5; c.strokeStyle = M; c.stroke(); c.setLineDash([]);
    vaultNames.push([v, X(h.reduce((s, p) => s + p[0], 0) / h.length), Y(Math.min(...h.map((p) => p[1]))) - 12]);
  }
  /* islands */
  for (const s of sc0.isl) {
    s.hull = hullOf(s.nodes, 34); const off = (pair && !pair.includes(s.id)) || (focus && !s.nodes.some((n) => lit.has(n))), on = hov?.isl === s; hullPath(c, s.hull);
    c.globalAlpha = (off ? .02 : .042) * (isDark() ? 1.25 : 1); c.fillStyle = T; c.fill(); c.globalAlpha = on ? .5 : off ? .08 : .16; c.lineWidth = on ? 1.5 : 1; c.strokeStyle = T; c.stroke(); s.off = off;
  }
  /* automatic lists, then links in the text */
  const lines = (list, alpha, w, dash) => { c.lineWidth = w; c.setLineDash(dash || []); c.strokeStyle = T; for (const [a, b] of list) { const near = focusPage && (a === focusPage || b === focusPage); c.globalAlpha = (near ? .55 : focus || pair ? (dimN(a) || dimN(b) ? alpha * .25 : alpha) : alpha) * Math.min(a.a, b.a); c.beginPath(); c.moveTo(X(a.x), Y(a.y)); c.lineTo(X(b.x), Y(b.y)); c.stroke(); } c.setLineDash([]); };
  if (gs.show.auto) lines(sc0.auto, .13, 1);
  if (gs.show.text) lines(sc0.text, far ? .1 : .2, 1);
  /* connections: from far one line for two islands with their number, from near each on its own */
  const strong = (l) => l === sel || l === hov?.link || (focusPage && (l.A === focusPage || l.B === focusPage));
  if (far) {
    const B = new Map(); for (const l of links) { const a = l.A.isl, b = l.B.isl; if (!a || !b || a === b) continue; const k = [a.id, b.id].sort().join('|'); if (!B.has(k)) B.set(k, { k, a, b, n: 0, fresh: 0 }); const o = B.get(k); o.n++; if (l.st === 'new') o.fresh++; }
    for (const o of B.values()) {
      const ax = o.a.nodes.reduce((s, n) => s + n.x, 0) / o.a.nodes.length, ay = o.a.nodes.reduce((s, n) => s + n.y, 0) / o.a.nodes.length, bx = o.b.nodes.reduce((s, n) => s + n.x, 0) / o.b.nodes.length, by = o.b.nodes.reduce((s, n) => s + n.y, 0) / o.b.nodes.length;
      const edge = (h, x, y, tx, ty) => { let lo = 0, hi = 1; for (let i = 0; i < 14; i++) { const m = (lo + hi) / 2; if (inHull(h, x + (tx - x) * m, y + (ty - y) * m)) lo = m; else hi = m; } return [x + (tx - x) * hi, y + (ty - y) * hi]; };
      const [x1, y1] = edge(o.a.hull, ax, ay, bx, by), [x2, y2] = edge(o.b.hull, bx, by, ax, ay), on = hov?.bundle === o.k || gs.pair === o.k, off = (pair && !on) || focus;
      const dx = x2 - x1, dy = y2 - y1, len = Math.hypot(dx, dy) || 1, others = sc0.isl.filter((s) => s !== o.a && s !== o.b); let least = Infinity, bend = 0;
      for (const v of [0, .14, -.14, .28, -.28, .44, -.44, .62, -.62, .8, -.8]) { let cost = Math.abs(v) * 9; const g = [x1, y1, (x1 + x2) / 2 - dy * v, (y1 + y2) / 2 + dx * v, x2, y2]; for (let i = 1; i < 20; i++) { const [px, py] = onCurve(g, i / 20); if (others.some((s) => inHull(s.hull, px, py))) cost += 4; if ([o.a, o.b].some((s) => i > 2 && i < 18 && inHull(s.hull, px, py))) cost += 2; } if (cost < least) { least = cost; bend = v; } }
      o.p = [X(x1), Y(y1), X((x1 + x2) / 2 - dy * bend), Y((y1 + y2) / 2 + dx * bend), X(x2), Y(y2)]; c.globalAlpha = off ? .12 : on ? .9 : .5; c.strokeStyle = T; c.lineWidth = 1.4 + o.n * 1.5; c.beginPath(); c.moveTo(o.p[0], o.p[1]); c.quadraticCurveTo(o.p[2], o.p[3], o.p[4], o.p[5]); c.stroke(); o.off = off; hits.bundles.push(o);
    }
  }
  for (const l of links) {
    if (far && !strong(l) && l.A.isl && l.B.isl && l.A.isl !== l.B.isl) continue;
    const p = curve(l), on = strong(l), off = !on && ((focus && !(lit.has(l.A) && lit.has(l.B))) || !pairOn(l)), fresh = l.st === 'new', pulse = l.born ? clamp(1 - (performance.now() - l.born) / 1400, 0, 1) : 0;
    c.globalAlpha = (off ? .1 : on ? 1 : fresh ? .85 : .62) * Math.min(l.A.a, l.B.a); c.strokeStyle = fresh ? AC : T; c.lineWidth = (on ? 2.6 : 1.6) + pulse * 4; c.setLineDash(fresh ? [6, 5] : []); c.beginPath(); c.moveTo(p[0], p[1]); c.quadraticCurveTo(p[2], p[3], p[4], p[5]); c.stroke(); c.setLineDash([]); hits.curves.push({ l, p }); if (pulse) paintSoon();
  }
  /* pages */
  for (const n of sc0.nodes) {
    const x = X(n.x), y = Y(n.y), r = rOf(n), off = dimN(n); if (x < -20 || y < -20 || x > gw + 20 || y > gh + 20) continue; const on = n === page || (sel && (n === sel.A || n === sel.B));
    c.globalAlpha = n.a; c.beginPath(); c.arc(x, y, r + 1.6, 0, 7); c.fillStyle = BG; if (!off) c.fill();
    c.globalAlpha = n.a * (off ? .2 : 1); c.beginPath(); c.arc(x, y, n.note ? r - .7 : n.shared ? r * .6 : r, 0, 7); if (n.note) { c.fillStyle = BG; c.fill(); c.lineWidth = 1.5; c.strokeStyle = M; c.stroke(); } else { c.fillStyle = on ? AC : T; c.fill(); }
    if (n.shared) { c.beginPath(); c.arc(x, y, r + .8, 0, 7); c.lineWidth = 1.4; c.strokeStyle = on ? AC : T; c.stroke(); }
    if (on) { c.beginPath(); c.arc(x, y, r + 4.5, 0, 7); c.lineWidth = 1.6; c.strokeStyle = AC; c.stroke(); }
  }
  /* names: island first, then what matters most; a name that finds no free place waits for a closer look */
  const boxes = [], free = (b) => !boxes.some((o) => o[0] < b[2] && o[2] > b[0] && o[1] < b[3] && o[3] > b[1]); c.lineJoin = 'round';
  for (const [v, cx, y] of vaultNames) {
    const name = vaultOf(v).name, font = `650 14px ${F}`, w = wide(name, font), note = v === gs.active ? '' : 'read only', nw = note ? wide(note, `450 12px ${F}`) + 8 : 0, x = cx - (w + nw) / 2;
    c.globalAlpha = 1; c.textAlign = 'left'; c.lineWidth = 5; c.strokeStyle = BG; c.font = font; c.strokeText(name, x, y); c.fillStyle = T; c.fillText(name, x, y); if (note) { c.font = `450 12px ${F}`; c.strokeText(note, x + w + 8, y); c.fillStyle = M; c.fillText(note, x + w + 8, y); } boxes.push([x - 4, y - 14, x + w + nw + 4, y + 5]);
  }
  for (const s of sc0.isl) {
    const hx = s.hull.map((p) => X(p[0])), top = Y(Math.min(...s.hull.map((p) => p[1]))), cx = (Math.min(...hx) + Math.max(...hx)) / 2, font = `620 13px ${F}`, room = Math.max(150, Math.max(...hx) - Math.min(...hx) + 40); let name = s.name; while (wide(name, font) > room && name.length > 8) name = name.replace(/…$/, '').slice(0, -2).trimEnd() + '…';
    const w = wide(name, font), num = String(sc0.mode === 'folder' ? s.nodes.length : gCount(s.id)), nw = wide(num, `450 12px ${F}`), low = Y(Math.max(...s.hull.map((p) => p[1]))), seen = Math.max(...hx) > 0 && Math.min(...hx) < gw && low > 40 && top < gh, y = seen ? Math.max(top - 8, 32) : top - 8, x = seen ? clamp(cx - (w + 7 + nw) / 2, y < 60 ? (sc0.mode === 'folder' ? 290 : 96) : 12, gw - w - nw - 22) : cx - (w + 7 + nw) / 2; c.globalAlpha = s.off ? .35 : 1; c.textAlign = 'left'; c.lineWidth = 5; c.strokeStyle = BG; c.font = font; c.strokeText(name, x, y); c.fillStyle = T; c.fillText(name, x, y); c.font = `450 12px ${F}`; c.strokeText(num, x + w + 7, y); c.fillStyle = M; c.fillText(num, x + w + 7, y);
    if (hov?.title === s) { c.globalAlpha = .6; c.fillStyle = T; c.fillRect(x, y + 3, w, 1); } const b = [x - 4, y - 13, x + w + nw + 11, y + 5]; boxes.push(b); hits.titles.push({ s, b });
  }
  for (const o of hits.bundles) {   // the number of connections looks for a free place on its line
    const spot = [.5, .42, .58, .34, .66, .26, .74, .18, .82].map((t) => onCurve(o.p, t)), clear = ([x, y]) => !sc0.isl.some((i) => inHull(i.hull, (x - cam.x) / cam.k, (y - cam.y) / cam.k)), open = spot.filter(([x, y]) => free([x - 13, y - 13, x + 13, y + 13])), at = open.find(clear) || open[0]; [o.x, o.y] = at || spot[0]; if (!at && !gs.pair) { o.x = -99; continue; } const on = hov?.bundle === o.k || gs.pair === o.k; o.r = 11; c.globalAlpha = o.off ? .3 : 1; c.beginPath(); c.arc(o.x, o.y, o.r, 0, 7); c.fillStyle = on ? T : BG; c.fill(); c.lineWidth = 1.4; c.strokeStyle = T; c.stroke(); c.fillStyle = on ? BG : T; c.textAlign = 'center'; c.font = `620 12px ${F}`; c.fillText(o.n, o.x, o.y + 4.2);
    if (o.fresh) { c.beginPath(); c.arc(o.x + 9, o.y - 9, 4.6, 0, 7); c.fillStyle = BG; c.fill(); c.beginPath(); c.arc(o.x + 9, o.y - 9, 3.4, 0, 7); c.fillStyle = AC; c.fill(); } boxes.push([o.x - 12, o.y - 12, o.x + 12, o.y + 12]);
  }
  const ends = new Set(links.flatMap((l) => [l.A, l.B])), rank = (n) => (n === hov?.node ? 100 : 0) + (sel && (n === sel.A || n === sel.B) ? 90 : 0) + (n === page ? 80 : 0) + (focus && lit.has(n) ? 40 : 0) + (n.shared ? 20 : 0) + (ends.has(n) ? 16 : 0) + n.deg;
  const cand = sc0.nodes.filter((n) => (far ? rank(n) >= 36 || n.shared || (ends.has(n) && cam.k > .3) : true) && !(focus && !lit.has(n)) && !dimN(n)).sort((a, b) => rank(b) - rank(a));
  const dots = sc0.nodes.map((n) => [X(n.x), Y(n.y), rOf(n)]);
  for (const n of cand) {
    const x = X(n.x), y = Y(n.y); if (x < -40 || y < -10 || x > gw + 40 || y > gh + 10) continue;
    const must = rank(n) >= 80, bold = must || ends.has(n) || n.shared, font = `${bold ? 560 : 450} ${far ? 11.5 : 12}px ${F}`, t = clip(n.t, 30), w = wide(t, font), o = rOf(n) + 5;
    const spots = [[x + o, y + 4], [x - o - w, y + 4], [x - w / 2, y + o + 11], [x - w / 2, y - o - 3]].map(([a, b]) => ({ a, b, box: [a - 2, b - 10, a + w + 2, b + 3] }));
    const inside = (b) => b[0] > 4 && b[2] < gw - 4, off = (b) => dots.some(([dx, dy, r]) => (dx !== x || dy !== y) && dx + r > b[0] && dx - r < b[2] && dy + r > b[1] && dy - r < b[3]);
    // the ends of a connection may cover a neighbour's dot, an ordinary name may not
    const s = spots.find(({ box }) => inside(box) && free(box) && !off(box)) || (bold ? spots.find(({ box }) => inside(box) && free(box)) : null) || (must ? spots[0] : null); if (!s) continue;
    boxes.push(s.box); c.globalAlpha = n.a; c.textAlign = 'left'; c.font = font; c.lineWidth = 4; c.strokeStyle = BG; c.strokeText(t, s.a, s.b); c.fillStyle = bold ? T : MS; c.fillText(t, s.a, s.b); hits.labels.push({ n, box: s.box });
  }
  c.globalAlpha = 1;
}
function hitAt(x, y) {
  let best = null, d0 = 13; for (const n of sc0.nodes) { const d = Math.hypot(X(n.x) - x, Y(n.y) - y) - rOf(n); if (d < d0) { d0 = d; best = n; } } if (best && d0 < 5) return { node: best };
  const inb = (b) => x >= b[0] && x <= b[2] && y >= b[1] && y <= b[3]; const t = hits.titles.find((o) => inb(o.b)); if (t) return { title: t.s, isl: t.s };
  const o = hits.bundles.find((b) => { if (Math.hypot(b.x - x, b.y - y) < 14) return true; for (let i = 1; i < 24; i++) { const [px, py] = onCurve(b.p, i / 24); if (Math.hypot(px - x, py - y) < 8) return true; } return false; }); if (o) return { bundle: o.k };
  const lb = hits.labels.find((l) => inb(l.box)); if (lb) return { node: lb.n }; if (best) return { node: best };
  for (const { l, p } of hits.curves) for (let i = 1; i < 24; i++) { const [a, b] = onCurve(p, i / 24); if (Math.hypot(a - x, b - y) < 7) return { link: l }; }
  const gx = (x - cam.x) / cam.k, gy = (y - cam.y) / cam.k, s = sc0.isl.find((i) => i.hull && inHull(i.hull, gx, gy)); return s ? { isl: s } : null;
}
const sameHit = (a, b) => a?.node === b?.node && a?.link === b?.link && a?.bundle === b?.bundle && a?.isl === b?.isl && a?.title === b?.title;
const lookAt = (pts, max) => fly(fitBox(pts, [90, 90, 90, 80], max));
function showLink(l) { gs.moved = true; lookAt([l.A, l.B], 1.15); }
function mountGraph() {
  const el = $('#gcv'); if (!el) { gcv = null; return; }
  const sc = gScope(route.p); let first = false;
  if (el !== gcv) {
    gcv = el; gctx = el.getContext('2d'); first = true; sc0.key = ''; sc0.nodes = []; let drag = null;
    const size = () => { const b = el.parentElement.getBoundingClientRect(), d = devicePixelRatio || 1; if (!b.width || (b.width === gw && b.height === gh && el.width)) return false; gw = b.width; gh = b.height; el.width = gw * d; el.height = gh * d; el.style.width = gw + 'px'; el.style.height = gh + 'px'; return true; };
    gw = 0; size(); new ResizeObserver(() => { if (size()) { if (gs.moved) paintGraph(); else if (Math.abs(Math.log(sheetAsp() / sc0.asp)) > .5) { sc0.key = ''; mountGraph(); } else fly(fitAll(), 0); } }).observe(el.parentElement);
    const at = (e) => { const b = el.getBoundingClientRect(); return [e.clientX - b.left, e.clientY - b.top]; };
    el.addEventListener('pointerdown', (e) => { drag = { x: e.clientX, y: e.clientY, moved: false }; gAnim = null; try { el.setPointerCapture(e.pointerId); } catch { /* a synthetic pointer */ } });
    el.addEventListener('pointermove', (e) => {
      if (!drag) { const h = hitAt(...at(e)); if (!sameHit(h, gs.hover)) { gs.hover = h; el.style.cursor = h && (h.node || h.link || h.bundle || h.title) ? 'pointer' : 'grab'; paintSoon(); } return; }
      const dx = e.clientX - drag.x, dy = e.clientY - drag.y; if (!drag.moved && Math.hypot(dx, dy) < 4) return; drag.moved = true; gs.moved = true; gs.hover = null; el.style.cursor = 'grabbing'; cam.x += dx; cam.y += dy; drag.x = e.clientX; drag.y = e.clientY; paintSoon();
    });
    el.addEventListener('pointerup', (e) => { const d = drag; drag = null; el.style.cursor = 'grab'; if (d && !d.moved) tapGraph(hitAt(...at(e))); });
    el.addEventListener('pointerleave', () => { if (gs.hover) { gs.hover = null; paintSoon(); } });
    el.addEventListener('dblclick', (e) => { const h = hitAt(...at(e)); if (h?.isl && !h.node && sc0.mode !== 'folder') gGo({ in: h.isl.folder, l: undefined, n: undefined }); });
    el.addEventListener('wheel', (e) => { e.preventDefault(); gAnim = null; gs.moved = true; const [x, y] = at(e); if (e.ctrlKey || e.metaKey || Math.abs(e.deltaY) > 40) zoomGraph(Math.exp(-e.deltaY * (e.ctrlKey ? .01 : .0016)), x, y); else { cam.x -= e.deltaX; cam.y -= e.deltaY; paintSoon(); } }, { passive: false });
  }
  if (sc0.key !== sc.key) { const morphs = buildScene(sc); gs.moved = false; const l = gLink(route.p.l); fly(l && linkIn(sc, l) ? fitBox([l.A, l.B], [90, 90, 90, 80], 1.15) : fitAll(), first || !morphs ? 0 : 640); if (l) gs.moved = true; } else paintSoon();
}
const fitAll = () => fitBox(sc0.isl.flatMap((s) => s.nodes).concat(sc0.bridges), sc0.mode === 'vaults' ? [64, 104, 64, 88] : sc0.mode === 'folder' ? [96, 124, 96, 84] : sc0.isl.length > 2 ? [64, 92, 64, 78] : [92, 92, 92, 74]);
function zoomGraph(f, x = gw / 2, y = gh / 2) { const k = clamp(cam.k * f, .16, 2.6), z = k / cam.k; cam.x = x - (x - cam.x) * z; cam.y = y - (y - cam.y) * z; cam.k = k; paintSoon(); }
function tapGraph(h) {
  gs.hover = null;
  if (h?.node) { gGo({ n: h.node.key, l: undefined }, true); gs.panel = true; return; }
  if (h?.link) { gs.panel = true; gs.tab = h.link.st; gGo({ l: h.link.id, n: undefined }, true); return; }
  if (h?.bundle) { gs.pair = gs.pair === h.bundle ? null : h.bundle; gs.panel = true; gGo({ l: undefined, n: undefined }, true); if (gs.pair) { const [a, b] = gs.pair.split('|'), pts = sc0.isl.filter((s) => s.id === a || s.id === b).flatMap((s) => s.nodes); gs.moved = true; fly(fitBox(pts, [56, 84, 56, 72])); const L1 = gLinks(gScope(route.p)).filter(pairHas); if (!L1.some((l) => l.st === gs.tab)) gs.tab = L1[0]?.st || gs.tab; draw(); } return; }
  if (h?.title) { gs.moved = true; fly(fitBox(h.title.nodes, [56, 84, 56, 72])); return; }
  if (route.p.n || route.p.l || gs.pair) { gs.pair = null; gGo({ l: undefined, n: undefined }, true); }
}
const pairHas = (l) => !gs.pair || (gs.pair.split('|').includes(l.A.isl?.id) && gs.pair.split('|').includes(l.B.isl?.id) && l.A.isl !== l.B.isl);
