// Supplied R053 src/js/{inbox,core}.js + data-r045.js. Template inputs here are the
// original static labels, generated numeric counts and booleans. React handles record text.
import { ic, esc } from '../reference/core';
const SK = {};
SK.ui = {
  sideHead: (title, actions = '') => `<div class="sd-head"><h2>${title}</h2>${actions}</div>`,
  search: (ph, attrs = '') => `<label class="field sd-search">${ic('search')}<input type="search" placeholder="${esc(ph)}" aria-label="${esc(ph)}" ${attrs}></label>`,
  group: (label) => `<div class="sd-group">${label}</div>`,
  row: ({ icon, text, n, act = 'noop', attrs = '', current = false, extra = '' }) =>
    `<button class="sd-row" data-act="${act}" ${attrs}${current ? ' aria-current="true"' : ''}>${icon ? ic(icon) : ''}<span class="t">${text}</span>${extra}${n !== null && n !== undefined ? `<span class="n">${n}</span>` : ''}</button>`,
  pageHead: ({ title, meta = '', actions = '' }) =>
    `<header class="pg-head"><h1 class="pg-title">${title}</h1>${meta ? `<div class="pg-meta">${meta}</div>` : ''}${actions ? `<div class="pg-actions">${actions}</div>` : ''}</header>`,
  st: (label, tone = '', icon = '') => `<span class="st"${tone ? ` data-tone="${tone}"` : ''}>${icon ? ic(icon, icon === 'loader-circle' ? 'spin' : '') : ''}${label}</span>`,
  empty: ({ title, text = '', action = '' }) => `<div class="empty"><div class="empty__art" data-fx="halftone" aria-hidden="true"></div><h3>${title}</h3>${text ? `<p>${text}</p>` : ''}${action}</div>`,
  seg: (items, cur, act, label = '') => `<div class="seg" role="group"${label ? ` aria-label="${esc(label)}"` : ''}>${items.map(([v, l, i]) =>
    `<button type="button" data-act="${act}" data-v="${v}" aria-pressed="${v === cur}">${i ? ic(i) : ''}${l}</button>`).join('')}</div>`,
  tabs: (items, cur, act, label = '') => `<div class="tabs" role="tablist"${label ? ` aria-label="${esc(label)}"` : ''}>${items.map(([v, l, n]) =>
    `<button type="button" role="tab" data-act="${act}" data-v="${v}" aria-selected="${v === cur}">${l}${n !== null && n !== undefined ? `<span class="n">${n}</span>` : ''}</button>`).join('')}</div>`,
};
const D = {};
  D.notifyRules = [
    ['Decisions', 'Disagreements, moved links, doubtful corrections', true],
    ['Materials ready', 'When reading a material finishes', true],
    ['New connections', 'When the wiki links two pages', false],
    ['Exports', 'When an export finishes or fails', true],
  ];

  const TONE = { link_failed: 'danger', discrepancy: 'warn', material_ready: 'accent', doubtful_corrections: 'warn', connections_found: 'accent', export_done: '', concept_updated: 'accent' };
  const OPEN = { material_ready: 'Open', connections_found: 'See the link', export_done: 'Show in folder', concept_updated: 'Open the page' };
  const DAY = (w) => (/ago|Today|Just now/.test(w) ? 'Today' : w === 'Yesterday' ? 'Yesterday' : 'Earlier this week');
  const DAYS = ['Today', 'Yesterday', 'Earlier this week'];
export { TONE, OPEN, DAY, DAYS };
export function header(unread) {
    return SK.ui.pageHead({ title: 'Notifications', meta: unread ? `<span><b>${unread}</b> unread</span>` : '<span>All read</span>',
        actions: `<button class="btn ghost sm" data-act="nb-read-all"${unread ? '' : ' disabled'}>${ic('check')}Mark all read</button>` });
}
export function tabs(f, decisions) {
    return SK.ui.tabs([['all', 'All'], ['decisions', 'Decisions', decisions || null], ['updates', 'Updates']], f, 'nb-filter', 'Show');
}
export function side(f, unread, decisions, rules) {
    return `${SK.ui.sideHead('Notifications')}<div class="sd-list">
      ${SK.ui.row({ icon: 'bell', text: 'All', act: 'nb-filter', attrs: 'data-v="all"', current: f === 'all', n: unread || null })}
      ${SK.ui.row({ icon: 'hand', text: 'Decisions', act: 'nb-filter', attrs: 'data-v="decisions"', current: f === 'decisions', n: decisions || null })}
      ${SK.ui.row({ icon: 'bell-ring', text: 'Updates', act: 'nb-filter', attrs: 'data-v="updates"', current: f === 'updates' })}
      ${SK.ui.group('Notify me about')}
      <div class="nb-rules">${D.notifyRules.map(([l, h], i) => `<div class="nb-rule"><span><b>${esc(l)}</b><small>${esc(h)}</small></span>
        <button class="switch" role="switch" aria-checked="${rules[i]}" aria-label="${esc(l)}" data-act="nb-rule" data-i="${i}"></button></div>`).join('')}</div>
      <p class="nb-quiet">Quiet while recording. Decisions wait; nothing pops up.</p>
    </div>`;
  }

export function clearHTML() {    return `<div class="nb-clear"><div class="nb-clear__art" data-fx="halftone" aria-hidden="true"></div><div><b>Nothing needs you</b><p>SKAZ asks here when a source and the wiki disagree, a link moves, or a recording has doubtful words.</p></div></div>`;
  }
