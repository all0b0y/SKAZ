import { isPageHidden } from '../shared/visibility';
// Objects and actions from r053 src/js. The component supplies live data and owns cleanup.
import { $, $$ } from '../reference/core';

const still = () => isPageHidden() || !document.hasFocus() || document.documentElement.dataset.motion === 'calm';
const SK = {
  still, calm: still,
  z: () => document.querySelector('.kb-app')?.currentCSSZoom || 1,
};

// fx50.js
SK.anchorAt = (el, x, y, h) => {
  el.style.cssText = `left:${x}px;top:${y}px${h !== null && h !== undefined ? `;height:${h}px` : ''}`;
  const got = el.getBoundingClientRect();
  const z = el.currentCSSZoom || 1;   // r051: a correction measured on screen is divided back into the frame's pixels
  if (Math.abs(got.left - x) > 0.5 || Math.abs(got.top - y) > 0.5) { el.style.left = `${x + (x - got.left) / z}px`; el.style.top = `${y + (y - got.top) / z}px`; }
  return el;
};

// chat.js
export function scramble(el, word) {
  if (!el || el.dataset.word === word) {return;}
  el.dataset.word = word;
  clearInterval(el._t);
  if (SK.calm()) { el.textContent = word; return; }
  const GL = '·•∙●○◦';
  let k = 0;
  const len = word.length;
  el._t = setInterval(() => {
    k += 1;
    const fixed = Math.floor(k / 2);
    el.textContent = Array.from({ length: len }, (_, i) => (i < fixed ? word[i] : GL[(i + k) % GL.length])).join('');
    if (fixed >= len) { clearInterval(el._t); el.textContent = word; }
  }, 26);
}

export function stopScramble(el) {
  clearInterval(el._t);
  if (el.dataset.word) {el.textContent = el.dataset.word;}
}

// mention50.js
const EASE = 'cubic-bezier(.2,.8,.2,1)';
const SCOPES = [['all', 'All'], ['material', 'Materials'], ['wiki', 'Wiki'], ['study', 'Study'], ['folder', 'Folders'], ['chat', 'Chats']];
const TYPE_WORD = { pdf: 'PDF', book: 'Book', web: 'Web', link: 'Link', audio: 'Talk', video: 'Video', note: 'Note', image: 'Photo', slides: 'Slides' };

export const surname = (by) => (by.split(',')[0].trim().split(/\s+/).pop() || by).replaceAll(/[^\p{L}-]/gu, '');
const trunc = (s, n) => (s.length > n ? `${s.slice(0, n - 1).trim()}…` : s);
function fuzzy(q, text) {
  if (!q) {return { s: 0, at: [] };}
  const t = text.toLowerCase(), qq = q.toLowerCase();
  const direct = t.indexOf(qq);
  if (direct >= 0) {return { s: 100 - direct * 0.5 + (direct === 0 || /\W/.test(t[direct - 1]) ? 30 : 0), at: [...Array(qq.length).keys()].map((k) => direct + k) };}
  let s = 0, j = 0, prev = -2;
  const at = [];
  for (let i = 0; i < t.length && j < qq.length; i += 1) {
    if (t[i] !== qq[j]) {continue;}
    s += 4 + (i === prev + 1 ? 6 : 0) + (i === 0 || /\W/.test(t[i - 1]) ? 5 : 0);
    at.push(i); prev = i; j += 1;
  }
  return j === qq.length ? { s: s - at[0] * 0.2, at } : null;
}
const COPY = ['fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'lineHeight', 'letterSpacing', 'wordSpacing', 'textIndent', 'textTransform', 'tabSize',
  'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft', 'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth', 'boxSizing', 'whiteSpace', 'overflowWrap', 'wordBreak', 'textOverflow'];
export function fitMirror(f, mir) {
  const cs = getComputedStyle(f);
  for (const k of COPY) {mir.style[k] = cs[k];}
  mir.style.left = `${f.offsetLeft}px`; mir.style.top = `${f.offsetTop}px`;
  mir.style.width = `${f.offsetWidth}px`; mir.style.height = `${f.offsetHeight}px`;
}

export function flyTitle(mk, from, title) {
  if (!mk || still()) {return;}
  const to = mk.getBoundingClientRect();
  if (from) {   // the title flies into the field and becomes the token
    const fly = document.createElement('span');
    fly.className = 'm50-fly';
    fly.textContent = title.length > 42 ? `${title.slice(0, 41)}…` : title;
    $('.kb-app').append(fly);
    SK.anchorAt(fly, from.left, from.top);
    const w = fly.offsetWidth;
    fly.animate([{ transform: 'none', opacity: 1 }, { transform: `translate(${(to.left - from.left) / SK.z()}px, ${(to.top - from.top) / SK.z()}px) scale(${Math.max(0.3, to.width / SK.z() / w)}, 1)`, opacity: 0.2 }],
      { duration: 340, easing: EASE }).finished.then(() => fly.remove(), () => fly.remove());
  }
  mk.animate([{ transform: 'scale(.86)', opacity: 0.3 }, { transform: 'scale(1.04)', opacity: 1, offset: 0.7 }, { transform: 'none', opacity: 1 }], { duration: 420, delay: 180, easing: EASE, fill: 'backwards' });
}

// plan53.js
const live = (p) => p.steps.filter((s) => !s.rm);
const isDone = (p) => live(p).every((s) => s.st === 'done');
function summary(p) {
  const L = live(p);
  if (p.stopped) {return `stopped · ${L.filter((s) => s.st === 'done').length} of ${L.length} done`;}
  if (isDone(p)) {return `done · ${L.length} of ${L.length}`;}
  const k = L.findIndex((s) => s.st === 'run' || s.st === 'wait');
  return `${(k < 0 ? L.filter((s) => s.st === 'done').length : k) + 1} of ${L.length}`;
}
const nowStep = (p) => live(p).find((s) => s.st === 'run' || s.st === 'wait') || live(p).find((s) => s.st === 'todo') || live(p).at(-1);
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;


// ctx49.js
const ROWS = [['input', 'Input'], ['output', 'Output'], ['cachedInput', 'Cached input'], ['reasoningOutput', 'Reasoning']];
const num = new Intl.NumberFormat('en-US');
const kfmt = (v) => (v >= 1000 ? `${Math.round(v / 1000)}k` : String(Math.round(v)));
const pct = (u) => Math.round((u.used / u.window) * 100);
const level = (p) => (p >= 95 ? 'full' : p >= 80 ? 'high' : 'ok');
const left = (u) => Math.max(0, Math.round((u.window - u.used) / ((u.last.output || 1200) + 2600) / 10) * 10);
const state = (u) => { const p = pct(u); return p >= 95 ? 'Full — start a new chat to go on' : p >= 80 ? 'Almost full' : `Room for about ${left(u)} more answers`; };
const label = (u) => `Context ${pct(u)}% full. ${state(u)}`;
function enter(pop) {
  if (SK.still() || !pop) {return;}
  const t = $('.cx-big__t', pop), liq = $('.cx-glass__liq', pop);
  if (t) {t.animate([{ clipPath: 'inset(0 100% 0 0 round 99px)' }, { clipPath: 'inset(0 0% 0 0 round 99px)' }], { duration: 640, delay: 90, easing: 'cubic-bezier(.16,1,.3,1)', fill: 'backwards' });}
  if (liq) {liq.animate([{ transform: 'translateY(100%)' }, { transform: 'translateY(0)' }], { duration: 900, delay: 80, easing: 'cubic-bezier(.34,1.32,.5,1)', fill: 'backwards' });}
  $$('.cx-legend li', pop).forEach((li, i) => li.animate([{ opacity: 0, transform: 'translateX(-6px)' }, { opacity: 1, transform: 'none' }],
    { duration: 320, delay: 180 + i * 45, easing: 'cubic-bezier(.16,1,.3,1)', fill: 'backwards' }));
}

export { SCOPES, TYPE_WORD, trunc, fuzzy, summary, nowStep, isDone, plural, ROWS, num, kfmt, pct, level, state, label, enter };

// panels49.js
const calm = () => SK.still();
const SPRING = 'linear(0, 0.0072, 0.0281, 0.0614, 0.1055 6.4%, 0.2196, 0.3567 13.6%, 0.5081 18.1%, 0.6585 23.2%, 0.7795 28.2%, 0.8762, 0.9476 39%, 0.9977 45%, 1.0279 52%, 1.0384 59%, 1.0326 68%, 1.0106 86%, 1)';

export function pillTo(pop, animate = true) {
  const pill = $('.a9__pill', pop), b = $('.a9__seg [aria-selected=true]', pop);
  if (!pill || !b) {return;}
  if (!animate || calm()) {pill.style.transition = 'none';}
  pill.style.width = `${b.offsetWidth}px`;
  pill.style.transform = `translateX(${b.offsetLeft - 3}px)`;
  pill.offsetWidth; // eslint-disable-line no-unused-expressions
  pill.style.transition = '';
}
export function fitHeight(pop, animate = true) {
  const box = pop, pane = $(`.s9__pane[data-pane=${box.dataset.view}]`, pop);
  const from = box.offsetHeight, to = pane.offsetHeight;
  box.style.height = `${to}px`;
  if (animate && !calm() && Math.abs(from - to) > 2) {box.animate([{ height: `${from}px` }, { height: `${to}px` }], { duration: 420, easing: SPRING });}
}
export function animateDetails(sheet) {
  if (!calm()) {$$('.s9s__grid > *, .s9s__src', sheet).forEach((el, i) => el.animate([{ opacity: 0, transform: 'translateX(10px)' }, { opacity: 1, transform: 'none' }],
    { duration: 340, delay: 90 + i * 22, easing: 'cubic-bezier(.16,1,.3,1)', fill: 'backwards' }));}
}
function zRect() { const r = this.getBoundingClientRect(), z = SK.z(); return { left: r.left / z, top: r.top / z, right: r.right / z, bottom: r.bottom / z, width: r.width / z, height: r.height / z, x: r.x / z, y: r.y / z }; }
export function captureRows(pop) {
  return $$('.a9__it[aria-selected=true]',pop).map(el => ({ id:el.dataset.id, rect:zRect.call(el) }));
}
export function flyInto(row, sources, ids) {
  if (!row || calm()) {return;}
  const chips = $$('.cmp-mention', row);
  sources.forEach(({ id, rect }, i) => {
    const chip = chips[ids.indexOf(id)];
    if (!chip || !rect) {return;}
    const c = zRect.call(chip);
    chip.animate([{ transform: `translate(${rect.left - c.left}px, ${rect.top - c.top}px)`, width: `${rect.width}px`, opacity: 0.6, offset: 0 },
      { transform: 'none', width: `${c.width}px`, opacity: 1 }], { duration: 560, delay: i * 50, easing: SPRING, fill: 'backwards' });
  });
}
