// R053 js/fx50.js dropdown. Preserve Paper's escaping and keyboard interaction.
// Account for disabled choices and assemble at most the visible page.
import { $$, esc } from '../reference/core';
export function listHTML(o, filter = '') {
    const f = filter.trim().toLowerCase();
    let count = 0;
    const opt = ([v, l, sub, off]) => (f && !`${l} ${sub || ''}`.toLowerCase().includes(f) || ++count > o.limit ? '' : `<button type="button" class="dd50__o" role="option"${off ? ' disabled':''} data-act="dd50-pick" data-v="${esc(v)}" aria-selected="${v === o.cur}">
      <span class="dd50__ck" aria-hidden="true"><svg viewBox="0 0 16 16"><path d="M3.5 8.5 6.5 11.5 12.5 4.5"/></svg></span><span class="t"><b>${esc(l)}</b>${sub ? `<small>${esc(sub)}</small>` : ''}</span></button>`);
    const body = o.groups ? o.groups.map(([g, items]) => { const h = items.map(opt).join(''); return h ? `${g ? `<div class="dd50__g">${esc(g)}</div>` : ''}${h}` : ''; }).join('') : o.items.map(opt).join('');
    return { more: count > o.limit, html: body || `<p class="dd50__none">Nothing matches «${esc(filter)}»</p>` };
  }
  const opts = (pop) => $$('.dd50__o:enabled', pop);
export const focusRow = (pop, i) => {
    const os = opts(pop);
    if (!os.length) {return;}
    const el = os[(i + os.length) % os.length];
    os.forEach((x) => x.classList.toggle('is-kb', x === el));
    el.focus({ preventScroll: true });
    el.scrollIntoView({ block: 'nearest' });
    const list = el.closest('.dd50__list');
    list.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
    el.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
  };
