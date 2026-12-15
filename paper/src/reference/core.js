// R053 src/js/core.js · stateless helpers and object definitions from the supplied HTML.
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
const esc = (s) => String(s ?? '').replaceAll(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const ic = (n, cls = '') => `<svg class="i${cls ? ` ${cls}` : ''}" aria-hidden="true"><use href="#i-${n}"/></svg>`;
const mark = (n, cls = '') => `<svg class="mark${cls ? ` ${cls}` : ''}" aria-hidden="true"><use href="#b-${n}"/></svg>`;
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const num = new Intl.NumberFormat('en-US');
const plural = (n, one, many) => `${num.format(n)} ${n === 1 ? one : many}`;
const EASE = [0.16, 1, 0.3, 1];
const MAT_KIND = { pdf: ['file-text', 'PDF'], book: ['book', 'Book'], web: ['globe', 'Web page'], link: ['link', 'Link'], audio: ['audio-lines', 'Recording'],
  video: ['video', 'Video'], note: ['notebook-pen', 'Note'], image: ['image', 'Image'] };
const WIKI_KIND = { concept: ['lightbulb', 'Concept', 'Concepts'], note: ['notebook-pen', 'Note', 'Notes'], analysis: ['scale', 'Analysis', 'Analyses'],
  folder: ['folder-open', 'Folder overview', 'Folder overviews'] };
const STUDY_KIND = { deck: ['layers', 'Deck'], test: ['list-checks', 'Test'] };
const q = (t, tone) => `<span class="mst" data-tone="${tone}"><i aria-hidden="true"></i>${t}</span>`;
const matStatus = (m) => {
  if (m.status === 'processing') {return q(`Reading · ${Math.round((m.progress || 0) * 100)}%`, 'accent');}
  if (m.status === 'failed') {return q('Couldn’t read', 'danger');}
  if (m.status === 'attention') {return q(esc(m.attn) || 'Some pages have no text', 'warn');}
  if (m.fresh === 'changed') {return q('Changed at source', 'accent');}
  if (m.fresh === 'moved') {return q('Link moved', 'warn');}
  return '';
};
function anim(el, keyframes, opts = {}) {
  const MO=window.Motion;
  if (!el || !MO || document.documentElement.dataset.motion === 'calm') {return Promise.resolve();}
  try { return Promise.resolve(MO.animate(el, keyframes, { duration: 0.12, ease: EASE, ...opts })); }
  catch { return Promise.resolve(); }
}
function zRect() { const r = this.getBoundingClientRect(), z = document.querySelector('.kb-app')?.currentCSSZoom || 1; return { left: r.left / z, top: r.top / z, right: r.right / z, bottom: r.bottom / z, width: r.width / z, height: r.height / z, x: r.x / z, y: r.y / z }; }
function place(el, anchor, where, gap) {
  const app = zRect.call($('.kb-app'));   // r051: in the frame's own pixels, so the placement holds at every interface size
  const a = zRect.call(anchor);
  const w = el.offsetWidth, h = el.offsetHeight;
  const [preferredSide, align] = where.split('-');
  let side = preferredSide;
  const room = { top: a.top - app.top, bottom: app.bottom - a.bottom };
  if (side === 'bottom' && room.bottom < h + gap + 8 && room.top > room.bottom) {side = 'top';}
  if (side === 'top' && room.top < h + gap + 8 && room.bottom > room.top) {side = 'bottom';}
  if (side === 'right' && a.right + w + gap > app.right && a.left > w) {side='left';}
  let x, y;
  if (side === 'right') { x = a.right + gap; y = a.top; }
  else if (side === 'left') { x = a.left - w - gap; y = a.top; }
  else {
    y = side === 'bottom' ? a.bottom + gap : a.top - h - gap;
    x = align === 'end' ? a.right - w : align === 'center' ? a.left + a.width / 2 - w / 2 : a.left;
  }
  x = clamp(x - app.left, 8, app.width - w - 8);
  y = clamp(y - app.top, 8, app.height - h - 8);
  el.style.left = `${Math.round(x)}px`;
  el.style.top = `${Math.round(y)}px`;
  el.style.setProperty('--beak-x', Math.max(14,Math.min(w-14,a.left+a.width/2-app.left-x))+'px');
  el.dataset.side = side;
}
export { $, $$, ic, mark, esc, num, plural, MAT_KIND, WIKI_KIND, STUDY_KIND, matStatus, clamp, place, anim };
