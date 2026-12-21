/* The mockup's frame: route in the hash, one state object, string templates laid onto the page by a small morph.
   Every page is PAGES[section] = { top, mid, view, after?, key? }. Whatever would reach the backend is announced with call(): the same path or chat
   operation the app uses today. tools/check_api.py compares that list with paper/src. */
const $ = (s, r = document) => r.querySelector(s), $$ = (s, r = document) => [...r.querySelectorAll(s)];
const root = document.documentElement;
const esc = (t) => String(t ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const ic = (n, cls = '') => `<svg class="i ${cls}" aria-hidden="true"><use href="#i-${n}"/></svg>`;
const brandMark = (n) => `<svg class="mark" aria-hidden="true"><use href="#b-${n}"/></svg>`;
const plural = (n, one, many) => `${Number(n).toLocaleString('en')} ${n === 1 ? one : many}`;
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const clip = (t, n) => (t.length > n ? t.slice(0, n - 1).trimEnd() + '…' : t);
const on = (v, attr) => (v ? ` ${attr}="true"` : '');
const mmss = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
function rand(n) { const x = Math.sin(n * 91.7) * 43758.5; return x - Math.floor(x); }
const uid = (() => { let n = 0; return (p = 'x') => `${p}-${++n}`; })();

/* The mockup has no backend. call() names the request the app would send here; it is kept in window.SKAZ_CALLS and nothing leaves the page. */
const CALLS = window.SKAZ_CALLS = [];
function call(method, path, body) { CALLS.push({ method, path, body }); if (CALLS.length > 300) CALLS.shift(); }

/* ---------------------------------------------------------------- time: the demo lives on one fixed morning */
const NOW = new Date('2026-12-21T10:30:00');
const DAY_MS = 864e5;
const dateOf = (days) => new Date(+NOW - days * DAY_MS);
function ago(d) {
  const days = Math.floor((new Date(NOW).setHours(0, 0, 0, 0) - new Date(d).setHours(0, 0, 0, 0)) / DAY_MS);
  return days <= 0 ? 'Today' : days === 1 ? 'Yesterday' : d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}
const dayLabel = (d) => d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });

/* ---------------------------------------------------------------- look: the app's Look object, kept between visits */
const LOOK0 = { theme: 'light', bg: 'paper', side: 'open', bottom: 'explore', motion: 'full', animals: true, zoo: ['butterfly', 'moth', 'jelly', 'dragonfly', 'koi', 'crane'],
  zooSize: 'm', zooCount: 'some', scene: 'pond', accent: 'cobalt', base: 'milk', size: 'm', density: 'comfortable', measure: 'medium', sounds: 'off', provIcons: 'colour' };
const look = { ...LOOK0 };
try { Object.assign(look, JSON.parse(localStorage.getItem('skaz.r057') || '{}')); } catch { /* a private window keeps the defaults */ }
function setLook(change) {
  Object.assign(look, change);
  try { localStorage.setItem('skaz.r057', JSON.stringify(look)); } catch { /* fine without it */ }
  applyLook(); draw();
}
/* a narrow window folds the sidebar by itself; the saved choice waits for a wide one */
const narrow = matchMedia('(max-width: 1040px)'); let sideHere = 'closed';
narrow.addEventListener('change', () => { sideHere = 'closed'; applyLook(); draw(); });
function applyLook() {
  const system = look.theme === 'system';
  const dark = system ? matchMedia('(prefers-color-scheme: dark)').matches : look.theme === 'dark';
  Object.assign(root.dataset, { theme: dark ? 'dark' : 'light', bg: look.bg, side: narrow.matches ? sideHere : look.side, prov: look.provIcons, accent: look.accent, base: look.base, size: look.size,
    density: look.density, measure: look.measure, motion: look.motion });
}
const isDark = () => root.dataset.theme === 'dark';
const calm = () => look.motion !== 'full' || matchMedia('(prefers-reduced-motion: reduce)').matches;
const pets = () => (look.animals ? look.zoo : []);

/* ---------------------------------------------------------------- state and route */
const PAGES = {}, ACT = {}, INPUT = {}, CTX = {};
const UI = { pop: null, dlg: [], toasts: [], reader: null, palette: null, session: null, sel: new Set(), scroll: {} };
let route = { s: 'chats', p: {} };
const href = (s, p = {}) => { const q = new URLSearchParams(Object.entries(p).filter(([, v]) => v !== undefined && v !== null && v !== '')).toString(); return '#/' + s + (q ? '?' + q : ''); };
function parseRoute() {
  const [s, q = ''] = location.hash.replace(/^#\//, '').split('?');
  return { s: PAGES[s] ? s : 'chats', p: Object.fromEntries(new URLSearchParams(q)) };
}
function go(s, p, { replace = false } = {}) {
  const to = href(s, p);
  if (to === location.hash) { closePop(); draw(); return; }
  if (replace) { history.replaceState(null, '', to); onRoute(); } else location.hash = to;
}
const patchRoute = (change) => go(route.s, { ...route.p, ...change }, { replace: true });
function onRoute() {
  const next = parseRoute(), same = next.s === route.s;
  if (!same) UI.sel.clear();
  route = next; UI.pop = null; UI.palette = null;
  if (!same || next.s !== 'chats') UI.reader = null;
  PAGES[route.s].enter?.(route.p);
  draw();
}

/* ---------------------------------------------------------------- morph: lay a template over live nodes, keeping focus, scroll and canvases */
const keyOf = (n) => (n.nodeType === 1 ? n.dataset.k || n.id || '' : '');
function morph(el, html) { const t = document.createElement('template'); t.innerHTML = html; morphKids(el, t.content); }
function morphKids(a, b) {
  const keyed = new Map();
  for (const n of a.children) { const k = keyOf(n); if (k) keyed.set(k, n); }
  let x = a.firstChild;
  for (let y = b.firstChild; y;) {
    const after = y.nextSibling, k = keyOf(y), hit = k && keyed.get(k);
    if (hit && hit.nodeName === y.nodeName) { if (hit === x) x = x.nextSibling; else a.insertBefore(hit, x); morphNode(hit, y); }
    else if (!k && x && !keyOf(x) && x.nodeType === y.nodeType && x.nodeName === y.nodeName) { const cur = x; x = x.nextSibling; morphNode(cur, y); }
    else a.insertBefore(y, x);
    y = after;
  }
  while (x) { const n = x.nextSibling; x.remove(); x = n; }
}
function morphNode(a, b) {
  if (a.nodeType !== 1) { if (a.nodeValue !== b.nodeValue) a.nodeValue = b.nodeValue; return; }
  if (a.hasAttribute('data-keep')) return;   // canvases and other things a script owns
  for (const { name, value } of [...b.attributes]) if (a.getAttribute(name) !== value) a.setAttribute(name, value);
  for (const { name } of [...a.attributes]) if (!b.hasAttribute(name)) a.removeAttribute(name);
  if (a.nodeName === 'INPUT') {
    if (a.type === 'checkbox') a.checked = b.hasAttribute('checked');
    else if (a !== document.activeElement || b.hasAttribute('data-force')) a.value = b.getAttribute('value') ?? '';
    return;
  }
  if (a.nodeName === 'TEXTAREA') { if (a !== document.activeElement || b.hasAttribute('data-force')) a.value = b.value; return; }
  morphKids(a, b);
}

/* ---------------------------------------------------------------- drawing */
let queued = false;
function draw() { if (!queued) { queued = true; queueMicrotask(() => { queued = false; paint(); }); } }
const AFTER = [];   // run once after the next paint
const after = (fn) => AFTER.push(fn);
function paint() {
  const page = PAGES[route.s], p = route.p;
  const view = $('#sheet > .view');
  if (view) { const sc = $('[data-scroll]', view); if (sc) UI.scroll[view.dataset.k] = sc.scrollTop; }
  root.dataset.screen = route.s;
  drawSidebar(page, p);
  morph($('#tb'), page.top(p) + recorderSlot());
  morph($('#sheet'), page.view(p));
  $('#sheet').toggleAttribute('data-reader', !!UI.reader);
  morph($('#aside'), UI.reader ? readerAside(UI.reader) : '');
  $('#main').toggleAttribute('data-aside', !!UI.reader);
  const fresh = $('#sheet > .view');
  if (fresh && fresh !== view) { const sc = $('[data-scroll]', fresh); if (sc && UI.scroll[fresh.dataset.k] && !p.seg) sc.scrollTop = UI.scroll[fresh.dataset.k]; }
  drawOver();
  page.after?.(p, fresh !== view);
  petsAwake();
  while (AFTER.length) AFTER.shift()();
}
function drawOver() {
  morph($('#session'), UI.session ? `<div class="sess" data-k="${UI.session.key}" role="dialog" aria-modal="true" aria-label="${esc(UI.session.label)}" tabindex="-1">${UI.session.html()}</div>` : '');
  morph($('#dialogs'), UI.dlg.map((d) => `<div class="scrim" data-k="${d.key}" data-act="scrim"><div class="dlg ${d.cls || ''}" role="dialog" aria-modal="true" aria-label="${esc(d.label)}">${d.html()}</div></div>`).join('')
    + (UI.palette ? `<div class="scrim top" data-k="palette" data-act="scrim"><div class="dlg ps" role="dialog" aria-modal="true" aria-label="Search or ask">${paletteHTML()}</div></div>` : ''));
  morph($('#toasts'), UI.toasts.map((t) => `<div class="toast" data-k="${t.key}" data-tone="${t.tone}" role="status"><span>${esc(t.text)}</span>${t.action ? `<button class="btn ghost sm" data-act="toast" data-id="${t.key}">${esc(t.action[0])}</button>` : ''}</div>`).join(''));
  const pop = UI.pop;
  morph($('#pops'), pop ? `<div class="pop on ${pop.cls || ''}" data-k="${pop.key}" role="${pop.role || 'menu'}" aria-label="${esc(pop.label || '')}">${pop.html()}</div>` : '');
  if (pop) placePop(pop, $('#pops > .pop'));
  paintThumbs();
}
function placePop(pop, el) {
  const { rect } = pop, w = el.offsetWidth, h = el.offsetHeight, W = innerWidth, H = innerHeight;
  const up = pop.side === 'top' || (rect.bottom + h + 14 > H && rect.top > H - rect.bottom);
  const left = clamp(pop.align === 'end' ? rect.right - w : rect.left, 10, Math.max(10, W - w - 10));
  // A popover that opens upwards stays glued to its button while its height changes.
  Object.assign(el.style, up ? { left: left + 'px', top: 'auto', bottom: Math.min(H - rect.top + 6, H - h - 8) + 'px' } : { left: left + 'px', top: Math.min(rect.bottom + 6, Math.max(8, H - h - 8)) + 'px', bottom: 'auto' });
  el.style.transformOrigin = `${clamp(rect.left + rect.width / 2 - left, 12, w - 12)}px ${up ? '100%' : '0'}`;
}

/* ---------------------------------------------------------------- popovers, dialogs, toasts */
function openPop(anchor, html, opts = {}) {
  const key = opts.key || uid('pop');
  if (UI.pop && UI.pop.key === key) { closePop(); return; }
  const r = anchor.getBoundingClientRect ? anchor.getBoundingClientRect() : anchor;
  UI.pop = { key, html, rect: { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width }, anchor, ...opts };
  draw();
  after(() => $('#pops [data-focus]')?.focus({ preventScroll: true }));
}
function closePop() { if (UI.pop) { UI.pop = null; draw(); } }
const isPop = (key) => UI.pop?.key === key;
function openDialog(label, html, opts = {}) {
  UI.pop = null; UI.dlg.push({ key: uid('dlg'), label, html, ...opts }); draw();
  after(() => { const d = $$('#dialogs .dlg').at(-1); (d?.querySelector('[data-focus]') || d?.querySelector('button'))?.focus({ preventScroll: true }); });
}
function closeDialog() { const d = UI.dlg.pop(); d?.onClose?.(); UI.pop = null; draw(); }
function confirmBox({ title, text, action, danger, run }) {
  ACT['confirm-run'] = () => { closeDialog(); run(); };
  openDialog(title, () => `<h3>${esc(title)}</h3><p>${text}</p><div class="dlg-foot"><span class="sp"></span><button class="btn ghost" data-act="dlg-close">Cancel</button>
    <button class="btn ${danger ? 'danger' : 'fill'}" data-act="confirm-run" data-focus>${esc(action)}</button></div>`, { cls: 'small' });
}
function toast(text, tone = 'info', action) {
  const key = uid('t'); UI.toasts = [...UI.toasts.slice(-2), { key, text, tone, action }]; draw();
  setTimeout(() => { UI.toasts = UI.toasts.filter((t) => t.key !== key); draw(); }, action ? 6500 : 3600);
}
ACT.toast = (el) => { const t = UI.toasts.find((x) => x.key === el.dataset.id); UI.toasts = UI.toasts.filter((x) => x !== t); t?.action[1](); draw(); };
ACT['dlg-close'] = () => closeDialog();
ACT['pop-close'] = () => closePop();
ACT.scrim = (el, e) => { if (e.target !== el) return; if (UI.palette) { UI.palette = null; draw(); } else closeDialog(); };
ACT.noop = () => {};

/* ---------------------------------------------------------------- shared pieces of markup */
const list = (html, cls = '') => `<div class="hl-list ${cls}"><span class="hl off" data-keep></span>${html}</div>`;
/** A sidebar row. `to` is a route, `act` an action; `right` is a count or ready markup. */
function row({ icon, text, right = '', to, act, data = '', cur, cls = '', title }) {
  return `<button class="row ${cls}" ${to ? `data-go="${esc(to)}"` : `data-act="${act || 'noop'}"`} ${data}${cur ? ' aria-current="true"' : ''}${title ? ` title="${esc(title)}"` : ''}>${
    icon.startsWith('<') ? icon : ic(icon)}<span class="t">${esc(text)}</span>${typeof right === 'number' || (right && !String(right).startsWith('<')) ? `<span class="n">${right}</span>` : right}</button>`;
}
const lbl = (text, right = '') => `<div class="lbl">${text}<span class="sp"></span>${right}</div>`;
const sec = (text, note = '') => `<div class="sec">${text}${note ? `<span class="note">${note}</span>` : ''}</div>`;
const mi = (icon, text, act, data = '', more = '') => `<button class="mi" role="menuitem" data-act="${act}" ${data}>${icon.startsWith('<') ? icon : ic(icon)}<span class="t">${esc(text)}</span>${more}</button>`;
const miBad = (icon, text, act, data = '') => mi(icon, text, act, data).replace('class="mi"', 'class="mi danger"');
const sepLine = '<div class="mi-sep"></div>';
const okMark = ic('check', 'ok');
const pick = (key, label, value, act, data = '', small) => `<button class="pk${small ? ' sm' : ''}" data-act="${act}" ${data} aria-haspopup="menu"${isPop(key) ? ' aria-expanded="true"' : ''}>${label ? `${label} ` : ''}<b>${esc(value)}</b>${ic('chevron-down')}</button>`;
const seg = (items, cur, act, label) => `<span class="vseg" role="group" aria-label="${label}">${items.map(([v, l, icon]) => `<button data-act="${act}" data-v="${v}" aria-pressed="${v === cur}"${icon ? ` aria-label="${l}" title="${l}"` : ''}>${icon ? ic(icon) : l}</button>`).join('')}</span>`;
const sw = (value, act, label, data = '', off) => `<button class="switch" role="switch" aria-checked="${!!value}" aria-label="${esc(label)}" data-act="${act}" ${data}${off ? ' disabled' : ''}></button>`;
const spin = () => `<span class="gw">${ic('loader-circle', 'spin')}</span>`;
const waitDot = () => '<span class="wait"><i></i></span>';
const meter = (v) => `<span class="meter"><i style="width:${Math.round(v)}%"></i></span>`;
const readCell = (r) => (r === null || r === undefined ? '<span class="t-meta">Not opened</span>' : `<span class="read">${meter(r)}<span class="tnum">${r}%</span></span>`);
const status = (tone, text) => `<span class="mst" data-tone="${tone}"><i></i>${text}</span>`;
/** The top bar of a page: section › place, then numbers. `last` can be ready markup (a picker). */
function crumb(s, parts = []) {
  const [, i, l] = SECTIONS.find((x) => x[0] === s) || EXTRA[s];
  const steps = parts.filter(Boolean);
  return `<span class="crumb">${ic(i)}${steps.length ? `<button class="up" data-go="${s}">${l}</button>` : `<b>${l}</b>`}${steps.map((x, n) => ic('chevron-right', 'gt')
    + (x.html ? x.html : x.to !== undefined && n < steps.length - 1 ? `<button class="up" data-go="${esc(x.to)}">${esc(x.t)}</button>` : `<b class="ell ${x.cls || ''}">${esc(x.t)}</b>`)).join('')}</span>`;
}
const tmeta = (xs) => { const a = xs.filter(Boolean); return a.length ? `<span class="tmeta">${a.map((x) => `<span>${x}</span>`).join('')}</span>` : ''; };
/** An animal at rest. A canvas is drawn into it after the paint; with animals off it leaves no gap. */
const perch = (seed, { size = 13, cell = 5, kind, cls = '', wake = false } = {}) => (pets().length
  ? `<span class="perch ${cls}" data-keep data-k="pet-${seed}-${size}-${cell}-${kind || ''}" data-pet="${kind || ''}" data-seed="${seed}" data-size="${size}" data-cell="${cell}"${wake ? ' data-wake' : ''} aria-hidden="true"></span>` : '');
const empty = (seed, title, text, action = '') => `<div class="empty">${perch(seed, { size: 15, cell: 6 })}<h3>${title}</h3><p>${text}</p>${action}</div>`;
const loading = (label, seed = 3) => `<div class="loadr" role="status">${pets().length ? perch(seed, { size: 11, cell: 4, wake: true }) : spin()}<span>${label}</span></div>`;

let petsOff = new Map();
function petsAwake() {
  for (const [n, stop] of petsOff) if (!n.isConnected) { stop.abort(); petsOff.delete(n); }
  for (const n of $$('[data-pet]')) {
    const now = `${root.dataset.theme}:${pets().join()}:${look.motion}`;
    if (n._for === now) continue;
    n._for = now; petsOff.get(n)?.abort();
    if (!pets().length) { n.replaceChildren(); continue; }
    const c = new AbortController(); petsOff.set(n, c);
    const seed = Number(n.dataset.seed) || 1, kind = pets().includes(n.dataset.pet) ? n.dataset.pet : pets()[seed % pets().length];
    ZOO.mountPerch(n, kind, isDark(), calm(), c.signal, n.hasAttribute('data-wake'));
  }
}

/* ---------------------------------------------------------------- events: one listener of each kind */
document.addEventListener('click', (e) => {
  const t = e.target.closest('[data-act],[data-go]');
  if (UI.pop && !e.target.closest('.pop') && !(t && UI.pop.anchor === t)) { UI.pop = null; draw(); }
  if (!t || t.disabled || t.getAttribute('aria-disabled') === 'true') return;
  if (t.dataset.go !== undefined) {
    if (t.closest('.pop')) UI.pop = null;
    if (t.closest('.dlg')) { UI.dlg = []; UI.palette = null; }
    const [s, q = ''] = t.dataset.go.split('?'); UI.session = null; go(s, Object.fromEntries(new URLSearchParams(q))); return;
  }
  ACT[t.dataset.act]?.(t, e);
});
document.addEventListener('dblclick', (e) => { const t = e.target.closest('[data-dbl]'); if (t) ACT[t.dataset.dbl]?.(t, e); });
document.addEventListener('contextmenu', (e) => { const t = e.target.closest('[data-ctx]'); if (!t) return; e.preventDefault(); CTX[t.dataset.ctx]?.(t, { left: e.clientX, right: e.clientX, top: e.clientY - 6, bottom: e.clientY - 6, width: 0 }); });
document.addEventListener('input', (e) => { const n = e.target.dataset?.in; if (n) INPUT[n]?.(e.target.type === 'checkbox' ? e.target.checked : e.target.value, e.target); });
document.addEventListener('submit', (e) => { e.preventDefault(); const a = e.target.dataset.act; if (a) ACT[a]?.(e.target, e); });
addEventListener('hashchange', onRoute);
/* The follow-highlight slides to the row under the pointer and skips the open one. One listener serves every list, drawn or redrawn. */
const HL_ITEM = '.row, .item, .paper, .tbl tbody tr, .set-row';
let hlOn = null;
document.addEventListener('pointerover', (e) => {
  const r = e.target.closest?.(HL_ITEM), box = r?.closest('.hl-list'), hl = box?.querySelector(':scope > .hl');
  if (hlOn && hlOn !== hl) { hlOn.style.opacity = '0'; hlOn = null; }
  if (!hl) return;
  if (r.hasAttribute('aria-current') || r.getAttribute('aria-selected') === 'true' || r.classList.contains('nohl') || (r.classList.contains('fold') && r.getAttribute('aria-expanded') === 'true')) { hl.style.opacity = '0'; return; }
  const a = box.getBoundingClientRect(), b = r.getBoundingClientRect();
  hl.classList.toggle('off', hl.style.opacity !== '1');
  Object.assign(hl.style, { top: b.top - a.top + 'px', left: b.left - a.left + 'px', width: b.width + 'px', height: b.height + 'px', opacity: '1' });
  hlOn = hl;
});
document.addEventListener('pointerleave', () => { if (hlOn) { hlOn.style.opacity = '0'; hlOn = null; } });

const typing = () => !!document.activeElement?.closest('input, textarea, [contenteditable]');
document.addEventListener('keydown', (e) => {
  const mod = e.metaKey || e.ctrlKey, k = e.key.toLowerCase();
  if (mod && !e.shiftKey && !e.altKey) {
    const run = { k: () => openPalette(), n: () => { UI.session = null; UI.dlg = []; go('chats'); after(() => $('#cmp-field')?.focus()); }, i: () => openIntake(), ',': () => go('settings'), '\\': () => ACT.side() }[k];
    if (run) { e.preventDefault(); run(); return; }
    if (k === 'f' && route.s === 'chats' && route.p.c) { e.preventDefault(); ACT['ch-find'](); return; }
  }
  if (e.key === 'Escape') {
    if (UI.pop) closePop();
    else if (UI.palette) { UI.palette = null; draw(); }
    else if (UI.dlg.length) closeDialog();
    else if (UI.session) { UI.session.key2?.(e) ?? (UI.session = null); draw(); }
    else if (UI.reader) { UI.reader = null; draw(); }
    else if (UI.sel.size > 1) { UI.sel.clear(); draw(); }
    else { PAGES[route.s].key?.(e); return; }
    e.preventDefault(); return;
  }
  if (UI.palette) { paletteKey(e); return; }
  if (UI.pop?.keys?.(e)) { e.preventDefault(); return; }
  if (UI.dlg.length) return;
  if (UI.session) { UI.session.keys?.(e); return; }
  PAGES[route.s].key?.(e);
});
