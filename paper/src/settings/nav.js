// R053 js/core.js + js/settings.js. The sidebar is the original Paper template.
// Its section IDs, icons, labels and rows come exclusively from the static catalogue.
import { esc, ic } from '../reference/core';
import { navigation as NAV, rows as ROWS } from './catalog';
const SK = { ui:{
  group: (label) => `<div class="sd-group">${label}</div>`,
  row: ({ icon, text, n, act = 'noop', attrs = '', current = false, extra = '' }) =>
    `<button class="sd-row" data-act="${act}" ${attrs}${current ? ' aria-current="true"' : ''}>${icon ? ic(icon) : ''}<span class="t">${text}</span>${extra}${n !== undefined && n !== null ? `<span class="n">${n}</span>` : ''}</button>`,
} };
  const LABEL = Object.fromEntries(NAV.flatMap((g) => g.items.map(([id, l]) => [id, l])));
  const ICON = Object.fromEntries(NAV.flatMap((g) => g.items.map(([id, , i]) => [id, i])));
  SK.settingsRows = ROWS.map((r) => ({ ...r, sectionLabel: LABEL[r.section] }));
  export function navHTML(sec) {
    return NAV.map((g) => `${SK.ui.group(g.group)}${g.items.map(([id, l, i]) => SK.ui.row({ icon: i, text: l, act: 'set-sec', attrs: `data-v="${id}"`, current: id === sec })).join('')}`).join('');
  }
  export function results(q) {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    const hit = SK.settingsRows.filter((r) => words.every((w) => `${r.label} ${r.hint} ${r.group} ${r.sectionLabel} ${r.keywords}`.toLowerCase().includes(w)));
    if (!hit.length) {return `<p class="set-none">Nothing matches «${esc(q)}».</p>`;}
    return `${SK.ui.group(`${hit.length} ${hit.length === 1 ? 'row' : 'rows'}`)}${hit.slice(0, 24).map((r) => `<button class="sd-row set-hit" data-act="set-go" data-sec="${r.section}" data-row="${r.id}">${ic(ICON[r.section])}<span class="t"><b>${esc(r.label)}</b><small>${esc(r.sectionLabel)}${r.group ? ` · ${esc(r.group)}` : ''}</small></span></button>`).join('')}`;
  }

  /* ---------------------------------------------------------------- behaviour */
