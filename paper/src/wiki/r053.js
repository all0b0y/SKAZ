/* Extracted from the supplied skaz-053-paper.html src/js. No prototype models, demo mode or global events.
 * DOM measurements use the same r051 zoom shim scoped to this module instead of modifying prototypes. */
import { $, clamp, ic } from '../reference/core';
const SK = { clamp };
SK.z = () => document.querySelector('.kb-app')?.currentCSSZoom || 1;
function zRect() { const r = this.getBoundingClientRect(), z = SK.z(); return { left: r.left / z, top: r.top / z, right: r.right / z, bottom: r.bottom / z, width: r.width / z, height: r.height / z, x: r.x / z, y: r.y / z }; }
// screens.js · Wiki index
  const WIKI_ORDER = ['concept', 'note', 'analysis', 'folder'];
  const STATUS = { strong: ['Well supported', 'ok'], open: ['Open question', 'accent'], disputed: ['Disputed', 'danger'], fixed: ['Corrected', 'ok'] };
  const dotsN = (n, max = 6) => `<span class="dn" aria-label="${n}">${Array.from({ length: max }, (_, k) => `<i${k < n ? ' class="on"' : ''}></i>`).join('')}</span>`;
// reader50.js · article palette and tool buttons + figs52.js area button
  const COLORS = [['blue', 'Blue'], ['green', 'Green'], ['violet', 'Violet'], ['rose', 'Rose'], ['grey', 'Grey']];
const PAPER_TOOLS = [['select', 'Select', 'mouse-pointer-2'], ['hl', 'Highlight', 'highlighter'], ['ul', 'Underline', 'underline'], ['note', 'Note', 'sticky-note'], ['area', 'Select an area', 'square-dashed-mouse-pointer']];
// media52.js · image, slide and recording controls
const IMAGE_TOOLS = [['hand', 'Move', 'hand'], ['text', 'Select text', 'mouse-pointer-2'], ['area', 'Select an area', 'square-dashed-mouse-pointer']];
const SLIDE_TOOLS = [['text', 'Select text', 'mouse-pointer-2'], ['area', 'Select an area', 'square-dashed-mouse-pointer']];
const RATES = [0.75, 1, 1.25, 1.5, 1.75, 2];
  const fmt = (s) => { s = Math.max(0, Math.round(s)); const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60; return `${h ? `${h}:${String(m).padStart(2, '0')}` : String(m).padStart(2, '0')}:${String(x).padStart(2, '0')}`; };
  const KIND_LABEL = { moment: 'Moment', area: 'Area', figure: 'Figure', slide: 'Slide' };
  function titleOf(line) {
    let t = line.split(/(?<=[.?!])\s/)[0].replace(/^\w{1,6}:\s+/, '').replace(/[.?!]$/, '');
    t = t.charAt(0).toUpperCase() + t.slice(1);
    return t.length > 60 ? `${t.slice(0, 58).replace(/\s+\S*$/, '')}…` : t;
  }
  function chapterAt(v, t) { let c = 0; v.chapters.forEach(([s], i) => { if (t >= s) {c = i;} }); return c; }
  function textIn(root, area, selected) {
    const out = [];
    const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const r = document.createRange();
    for (let n = w.nextNode(); n; n = w.nextNode()) {
      if (n.parentElement?.closest('.m52-area, .m52-crop, [aria-hidden=true]:not(.m52-keep)')) {continue;}
      const re = /\S+/g;
      let m;
      while ((m = re.exec(n.data))) {
        r.setStart(n, m.index); r.setEnd(n, m.index + m[0].length);
        const b = zRect.call(r);
        const cx = (b.left + b.right) / 2, cy = (b.top + b.bottom) / 2;
        if (b.width && cx >= area.left && cx <= area.right && cy >= area.top && cy <= area.bottom) { out.push(m[0]); selected?.(r); }
      }
    }
    return out.join(' ').replaceAll(/\s+([.,;:!?%])/g, '$1');
  }
// figs52.js · compare
  function wireWipe(fig) {
    if (!fig || fig.dataset.wired) {return;}
    fig.dataset.wired = '1';
    const pic = $('.f52__pic', fig), h = $('.f52__wipe', fig);
    let on = false;
    const set = (e) => { const r = zRect.call(pic); fig.style.setProperty('--cut', `${SK.clamp(((e.clientX / SK.z() - r.left) / r.width) * 100, 0, 100).toFixed(2)}%`); };
    h.addEventListener('pointerdown', (e) => { on = true; h.setPointerCapture(e.pointerId); e.preventDefault(); });
    h.addEventListener('pointermove', (e) => { if (on) {set(e);} });
    h.addEventListener('pointerup', () => { on = false; });
    pic.addEventListener('click', (e) => { if (fig.dataset.view === 'cmp' && !e.target.closest('.f52__wipe')) {set(e);} });
    h.addEventListener('keydown', (e) => { if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') {return;} e.preventDefault(); const c = Number.parseFloat(fig.style.getPropertyValue('--cut')) || 50; fig.style.setProperty('--cut', `${SK.clamp(c + (e.key === 'ArrowLeft' ? -5 : 5), 0, 100)}%`); });
  }
// wiki51.js · word-level diff, return text parts for React escaping
  const diffParts = (a, b) => {
    // a word diff, enough for one paragraph: common prefix and suffix stay plain, the middle is struck out and inserted
    const A = a.split(/(\s+)/), B = b.split(/(\s+)/);
    let i = 0; while (i < A.length && i < B.length && A[i] === B[i]) {i++;}
    let j = 0; while (j < A.length - i && j < B.length - i && A[A.length - 1 - j] === B[B.length - 1 - j]) {j++;}
    const pre = A.slice(0, i).join(''), del = A.slice(i, A.length - j).join(''), ins = B.slice(i, B.length - j).join(''), post = A.slice(A.length - j).join('');
    return { pre, del, ins, post };
  };
// reader50.js · build the same trusted icon markup for the palette and tool switches.
function toolButtons(tools, selected) {
  return tools.map(([v,l,i]) => `<button type="button" role="radio" data-act="${tools === PAPER_TOOLS ? 'r50-tool' : 'm52-tool'}" data-v="${v}" aria-checked="${v === selected}" aria-label="${l}" data-tip="${l}" data-tip-pos="below">${ic(i)}</button>`).join('');
}
export { WIKI_ORDER, STATUS, dotsN, COLORS, PAPER_TOOLS, IMAGE_TOOLS, SLIDE_TOOLS,
  RATES, fmt, KIND_LABEL, titleOf, chapterAt, textIn, wireWipe, diffParts, toolButtons };

// The three popover interiors are reader50.js draftBar, hlMenu and selMenu.
// They use only the palette and icon constants. The mark ID stays in React state.
export function selectionButtons(mode, color) {
  const mk = { dataset: { c: color } }, i = 0;
  if (mode === 'draft') {return `
      ${COLORS.slice(0, 4).map(([c, l]) => `<button class="r50-dot" data-act="r51-dc" data-c="${c}" aria-pressed="${mk.dataset.c === c}" aria-label="${l}" data-tip="${l}"></button>`).join('')}
      <span class="r50-sel__sep"></span>
      <button data-act="r50-copy" aria-label="Copy" data-tip="Copy">${ic('copy')}</button>
      <button class="r50-sel__ask" data-act="r50-ask-sel">Ask</button>
      <button class="r51-keep" data-act="r51-keep" data-tip="Enter">${ic('check')}Keep</button>
      <button data-act="r51-drop" aria-label="Don't keep" data-tip="Esc">${ic('x')}</button>`;}
  if (mode === 'saved') {return `
      ${COLORS.slice(0, 4).map(([c, l]) => `<button class="r50-dot" data-act="r51-recolor" data-i="${i}" data-c="${c}" aria-pressed="${mk.dataset.c === c}" aria-label="${l}" data-tip="${l}"></button>`).join('')}
      <span class="r50-sel__sep"></span>
      <button data-act="r51-cmt" data-i="${i}" aria-label="Comment" data-tip="Comment">${ic('sticky-note')}</button>
      <button data-act="r51-ask-hl" data-i="${i}" aria-label="Ask about it" data-tip="Ask">${ic('message-circle')}</button>
      <button class="r51-delb" data-act="r51-del" data-i="${i}" aria-label="Delete highlight" data-tip="Delete">${ic('trash-2')}</button>`;}
  return `
      ${COLORS.slice(0, 4).map(([c, l]) => `<button class="r50-dot" data-act="r50-hl" data-c="${c}" aria-label="Highlight ${l.toLowerCase()}" data-tip="${l}"></button>`).join('')}
      <span class="r50-sel__sep"></span>
      <button data-act="r50-ul" aria-label="Underline" data-tip="Underline">${ic('underline')}</button>
      <button data-act="r50-note" aria-label="Note" data-tip="Note">${ic('sticky-note')}</button>
      <button data-act="r50-copy" aria-label="Copy" data-tip="Copy">${ic('copy')}</button>
      <button class="r50-sel__ask" data-act="r50-ask-sel">Ask</button>`;
}
// media52.js areaMenu, shared between web pages, documents, slides and photographs.
// figs52.js optional area action. The selected figure stays in component state.
export const redrawButton = `<button class="btn line sm" data-act="f52-data">${ic('chart-line')}Redraw chart</button>`;
export const areaButtons = `<button class="btn fill sm" data-act="m52-am-save">${ic('bookmark-plus')}Save fragment</button><button class="btn line sm" data-act="m52-am-ask">Ask</button><button class="r50-ib sm" data-act="m52-am-copy" aria-label="Copy the text in it" data-tip="Copy text">${ic('copy')}</button><button class="r50-ib sm" data-act="m52-am-x" aria-label="Clear the area" data-tip="Clear">${ic('x')}</button>`;
export function textInside(root, element, selected) { return textIn(root, zRect.call(element), selected); }
// media52.js image viewer. The mounting adapter takes dimensions from real local images.
export function photoFit(view, photo, rotation) {
  const I = { r:rotation };
      const vw = view.clientWidth, vh = view.clientHeight, pw = photo.offsetWidth, ph = photo.offsetHeight;
      const turned = I.r % 180 !== 0;
      I.s = Math.min((vw - 48) / (turned ? ph : pw), (vh - 48) / (turned ? pw : ph), 1.5);
      I.x = (vw - pw * I.s) / 2; I.y = (vh - ph * I.s) / 2;
  return {x:I.x, y:I.y, s:I.s};
}
export function photoZoom(pose, d, cx, cy) {
  const I = {...pose};
      const s = SK.clamp(I.s * (1 + d), 0.3, 4);
      I.x = cx - ((cx - I.x) * s) / I.s; I.y = cy - ((cy - I.y) * s) / I.s; I.s = s;
  return I;
}
