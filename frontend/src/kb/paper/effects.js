// r052 fx50. Client rects are in CSS pixels because the product scales type only.
const $ = (selector, root) => root.querySelector(selector);
const still = () => document.hidden || document.querySelector('.kb-app')?.dataset.motion !== 'full' ||
  window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
const SPRING = 'linear(0, 0.25 6%, 0.52 13%, 0.74 21%, 0.88 29%, 0.97 38%, 1.015 48%, 1.022 58%, 1.01 72%, 1)';

/* ---------------------------------------------------------------- sliding pills */
const SEG = '.kb-tabs, .seg, .set-seg, .z9-seg, .tabs, .a9-tabs, .s50-seg, .r50-tabs, .o50-seg, .m50__sc, .ex50-sc, .nf50-sc';
const ON = '[aria-checked="true"], [aria-pressed="true"], [aria-selected="true"], [aria-current="true"], .is-on';
let before = null;
document.addEventListener('pointerdown', (e) => {
  const seg = e.target.closest?.(SEG);
  if (!seg) { before = null; return; }
  const on = $(`:scope > ${ON.split(', ').join(', :scope > ')}`, seg);
  before = on ? { seg, r: on.getBoundingClientRect() } : null;
}, true);
document.addEventListener('click', () => {
  const b = before;
  before = null;
  if (!b || still()) return;
  requestAnimationFrame(() => {
    const seg = b.seg.isConnected ? b.seg : null;
    if (!seg) return;
    const on = $(`:scope > ${ON.split(', ').join(', :scope > ')}`, seg);
    if (!on) return;
    const r = on.getBoundingClientRect(), s = seg.getBoundingClientRect();
    if (Math.abs(r.left - b.r.left) < 1 && Math.abs(r.top - b.r.top) < 1) return;
    const pill = document.createElement('i');
    pill.className = 'fx50-pill';
    pill.setAttribute('aria-hidden', 'true');
    const cs = getComputedStyle(on);
    pill.style.cssText = `left:${r.left - s.left - seg.clientLeft}px;top:${r.top - s.top - seg.clientTop}px;width:${r.width}px;height:${r.height}px;border-radius:${cs.borderRadius};background:${cs.backgroundColor};box-shadow:${cs.boxShadow}`;
    if (getComputedStyle(seg).position === 'static') seg.style.position = 'relative';
    seg.prepend(pill);
    seg.classList.add('fx50-moving');
    pill.animate([{ transform: `translate(${b.r.left - r.left}px, ${b.r.top - r.top}px)`, width: `${b.r.width}px` }, { transform: 'none', width: `${r.width}px` }],
      { duration: 320, easing: SPRING }).finished.finally(() => { pill.remove(); seg.classList.remove('fx50-moving'); });
  });
});

/* ---------------------------------------------------------------- one highlight that follows the cursor
   r051: the highlight takes the shape of the row it is on. A row under a divider gets a rectangle that starts below the
   line and ends at the next one, with the card's own corners where the row touches the card's edge, so nothing pokes out
   of the card or over a neighbour. A row without dividers keeps its own rounded shape. In the «card» variant
   (html[data-rows=card]) the dividers around the highlighted row fade instead and the highlight is a rounded card inset in
   the row. All lengths are in the frame's own pixels (zRect), so the highlight stays on its row at every interface size. */
const LISTS = '.sd-list, .set-list, .pk-col, .dd50__list, .m50__list, .nf-list, .ex50-list, .nb-rules, .nb-log, .x-grp, .r50-toc, .r50-hls, .a51-list';
const ROWS = '.sd-row, .set-row, .pk-row, .dd50__o, .m50__o, .nf-row, .ex50-o, .nb-rule, .nb-log__r, .x-row, .r50-toc button, .r50-hls button, .a51-row';
const CURRENT = '[aria-current=true], [aria-current=page], [aria-current=step], .x-row.is-open';
const px = (v) => parseFloat(v) || 0;
let hlRow = null;
const markRow = (row) => {   // the highlighted row and the one under it carry a flag, so «card» can fade the lines between them
  if (hlRow === row) return;
  if (hlRow) { hlRow.removeAttribute('data-hl'); hlRow.nextElementSibling?.removeAttribute('data-hl-next'); }
  hlRow = row || null;
  if (hlRow) { hlRow.setAttribute('data-hl', ''); hlRow.nextElementSibling?.setAttribute('data-hl-next', ''); }
};
const divided = (row) => px(getComputedStyle(row).borderTopWidth) > 0 || px(row.nextElementSibling && getComputedStyle(row.nextElementSibling).borderTopWidth) > 0
  || px(row.previousElementSibling && getComputedStyle(row).borderTopWidth) > 0;
function fit(hl, list, row) {
  const lr = list.getBoundingClientRect(), r = row.getBoundingClientRect(), rs = getComputedStyle(row), ls = getComputedStyle(list);
  const lineTop = px(rs.borderTopWidth);
  let x = r.left - lr.left - list.clientLeft + list.scrollLeft, y = r.top - lr.top - list.clientTop + list.scrollTop + lineTop;
  let w = r.width, h = r.height - lineTop, rad = '';
  if (px(rs.borderTopLeftRadius) > 0) rad = rs.borderRadius;   // a row with its own shape: follow it
  else if (divided(row)) {
    if (document.documentElement.dataset.rows === 'card') { x += 4; w -= 8; y += 2; h -= 4; rad = '9px'; }
    else {
      const lrad = ls.borderTopLeftRadius, inset = list.clientTop;
      const top = r.top - lr.top <= inset + 1.5, bottom = lr.bottom - r.bottom <= list.clientTop + 1.5;
      rad = `${top ? lrad : 0} ${top ? lrad : 0} ${bottom ? lrad : 0} ${bottom ? lrad : 0}`;
    }
  }
  hl.style.transform = `translate(${x}px, ${y}px)`;
  hl.style.width = `${w}px`; hl.style.height = `${h}px`;
  hl.style.borderRadius = rad;
  // r052: the corners take the same curve as the row (or the card) under them, so the two outlines never differ
  hl.style.setProperty('corner-shape', !rad ? '' : px(rs.borderTopLeftRadius) ? rs.getPropertyValue('corner-shape') || '' : ls.getPropertyValue('corner-shape') || '');
}
document.addEventListener('pointerover', (e) => {
  const row = e.target.closest?.(ROWS);
  const list = row?.closest(LISTS) || e.target.closest?.(LISTS);
  if (!list) return;
  let hl = $(':scope > .fx50-hl', list);
  if (!row || row.parentElement?.closest(LISTS) !== list && row.closest(LISTS) !== list) { if (hl) delete hl.dataset.on; markRow(null); return; }
  // r052: the current row is already drawn as a raised sheet; a second, hover-coloured layer under or over it made two
  // outlines. The highlight leaves it alone (fades where it was) and the row keeps its own look.
  if (row.matches(CURRENT)) { if (hl) delete hl.dataset.on; markRow(null); return; }
  if (!hl) {
    hl = document.createElement('i');
    hl.className = 'fx50-hl';
    hl.setAttribute('aria-hidden', 'true');
    if (getComputedStyle(list).position === 'static') list.style.position = 'relative';
    list.append(hl);
  }
  const first = !hl.dataset.on;
  hl.style.transition = first || still() ? 'none' : '';
  fit(hl, list, row);
  hl.dataset.on = '1';
  markRow(row);
});
document.addEventListener('pointerout', (e) => {
  const list = e.target.closest?.(LISTS);
  if (!list || list.contains(e.relatedTarget)) return;
  const hl = $(':scope > .fx50-hl', list);
  if (hl) delete hl.dataset.on;
  markRow(null);
});
