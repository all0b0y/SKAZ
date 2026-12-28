import { isElement } from '../shared/dom';

const rows = '.sd-row,.sb-row';

/** One quiet highlight slides between the sidebar's rows, whichever panel is in it. It sits beside the
 * slots, never inside them, so React keeps full ownership of the lists. */
export function slideHighlight(card: HTMLElement) {
  const mark = document.createElement('span');
  mark.className = 'sb-hl';
  mark.setAttribute('aria-hidden', 'true');
  card.prepend(mark);
  let current: Element | null = null;

  function hide() {
    current = null;
    delete mark.dataset.on;
  }
  function show(row: Element) {
    const list = row.closest('.sd-list')?.getBoundingClientRect();
    const box = row.getBoundingClientRect();
    const frame = card.getBoundingClientRect();
    // A zoomed interface reports scaled boxes, while styles are set in its own pixels.
    const scale = frame.width / card.offsetWidth || 1;
    const top = Math.max(box.top, list?.top ?? box.top);
    const bottom = Math.min(box.bottom, list?.bottom ?? box.bottom);
    if (bottom <= top) {hide(); return;}
    // The first row does not slide in from wherever the pointer left off.
    if (!current) {
      mark.style.transition = 'none';
      requestAnimationFrame(() => {mark.style.transition = '';});
    }
    current = row;
    Object.assign(mark.style, {
      left: (box.left - frame.left) / scale + 'px', top: (top - frame.top) / scale + 'px',
      width: box.width / scale + 'px', height: (bottom - top) / scale + 'px',
    });
    mark.dataset.on = '';
  }
  const over = (event: PointerEvent) => {
    if (!isElement(event.target) || event.pointerType === 'touch') {return;}
    const row = event.target.closest(rows);
    if (!row || row.matches(':disabled')) {hide();}
    else if (row !== current) {show(row);}
  };
  card.addEventListener('pointerover', over);
  card.addEventListener('pointerleave', hide);
  card.addEventListener('scroll', hide, true);
  return () => {
    card.removeEventListener('pointerover', over);
    card.removeEventListener('pointerleave', hide);
    card.removeEventListener('scroll', hide, true);
    mark.remove();
  };
}
