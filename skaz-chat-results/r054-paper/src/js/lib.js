export const $ = (s, r = document) => r.querySelector(s);
export const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
export const ic = (n, cls = '') => `<svg class="i ${cls}" aria-hidden="true"><use href="#i-${n}"/></svg>`;
export const mark = (n) => `<svg class="mark" aria-hidden="true"><use href="#b-${n}"/></svg>`;
export const ib = (icon, label, cls = '') => `<button type="button" class="ib ${cls}" aria-label="${label}" data-tip="${label}" data-tip-pos="below">${ic(icon)}</button>`;
export const cite = (n, page = '') => `<button type="button" class="kb-cite" aria-label="Source ${n}${page ? `, ${page}` : ''}">${n}${page ? `<sub>${page}</sub>` : ''}</button>`;
export const own = '<span class="kb-cite is-own" title="The agent’s own knowledge, not from your library">own</span>';
const ST = { fix: 'Исправлено', draw: 'Перерисовано', add: 'Новое', back: 'Новое, нужен бэкенд', ret: 'Вернуть: было в старой версии' };
const out = [], toc = [];
export const group = (id, name, text) => { toc.push(`<a class="h" href="#${id}">${name}</a>`); out.push(`<h2 class="sb-g" id="${id}">${name}</h2><p>${text}</p>`); };
export const story = (id, name, st, where, text, html, full = false) => {
  toc.push(`<a href="#${id}">${id} ${name}</a>`);
  out.push(`<section class="sb-s" id="${id}"><header><span>${id}</span><div><h3>${name}</h3><p class="w"><b>${ST[st]}.</b> ${where}</p><p>${text}</p></div></header><div class="sb-st${full ? ' full' : ''}" lang="en">${html}</div></section>`);
};
export const page = () => ({ toc: toc.join(''), main: out.join('') });
const live = [];
export const onMount = (fn) => live.push(fn);
export const mountAll = () => live.forEach((fn) => fn());

/* ---------------------------------------------------------------- the window */
export const RAIL = [['chats', 'message-circle', 'Chats'], ['materials', 'library', 'Materials'], ['wiki', 'book-open', 'Wiki'], ['graph', 'graph', 'Graph'], ['explore', 'compass', 'Explore'], ['study', 'layers', 'Study'], ['notifications', 'bell', 'Notifications']];
export const rail = (cur, label) => `<nav class="kb-rail">${[...RAIL, null, ['settings', 'settings', 'Settings']].map((r) => (r ? `<button type="button" class="kb-rail__item" ${r[0] === cur ? 'aria-current="page" style="background:var(--kb-fill)"' : ''} ${r[0] === label ? 'data-labelled' : ''} aria-label="${r[2]}">${ic(r[1])}<span class="kb-rail__label">${ic(r[1])}${r[2]}</span></button>` : '<span class="kb-rail__sp"></span>')).join('')}</nav>`;
export const tabs = (list, cur = 0, more = 0) => `<div class="kb-tabs" role="tablist">${list.map((t, i) => `<div class="kb-tab" role="tab" aria-selected="${i === cur}" title="${esc(t)}"><span class="t">${esc(t)}</span><button type="button" class="x" aria-label="Close tab">${ic('x')}</button></div>`).join('')}${more ? `<button type="button" class="t54-more" aria-label="${more} more tabs">${more} more${ic('chevron-down')}</button>` : ''}${ib('plus', 'New chat', 'sm')}</div>`;
export const rec = (time) => (time ? `<span class="t54-rec"><i class="kb-recdot"></i><span class="tnum" data-clock="${time}"></span>${ib('pause', 'Pause')}${ib('square', 'Stop and save')}</span>` : ib('mic', 'Record'));
export const bar = (t, r) => `<header class="kb-titlebar"><div class="kb-lights"><i></i><i></i><i></i></div>${ib('panel-left', 'Toggle panel')}<div class="kb-titlebar__mid">${t}</div><div class="kb-titlebar__right" style="gap:2px">${ib('search', 'Search or ask ⌘K')}${r}</div></header>`;
export const win = ({ cur = 'chats', t = tabs(['Harness: две пустоты', 'FSRS против SM-2', 'План к экзамену']), r = rec(), side = '', main = '', aside = '', h = 640, label }) =>
  `<div class="sb-win" style="--h:${h}px"><div class="kb-app" data-motion="full" data-side="${side ? 'open' : 'closed'}" data-aside="${aside && aside !== '<span></span>' ? 'open' : 'closed'}">${bar(t, r)}<div class="kb-body">${rail(cur, label)}<aside class="kb-side"><div class="kb-side__in">${side}</div></aside><main class="kb-main"><div class="view">${main}</div></main><aside class="kb-aside"><div class="kb-aside__sheet">${aside}</div></aside></div></div></div>`;
export const dial = (cls = '') => `<span class="w54-dial ${cls}" aria-hidden="true"><i></i></span>`;
export const ICON = { wait: '<span class="w54-wait" aria-hidden="true"><i></i></span>' };
export const chatSide = `<div class="sd-head"><h2>Chats</h2>${ib('square-pen', 'New chat')}</div><label class="field sd-search">${ic('search')}<input placeholder="Search chats" aria-label="Search chats"></label>
  <div class="sd-list"><div class="sd-group">Today</div>${[['Harness: две пустоты', dial('sm'), 1], ['План к экзамену', '<span class="w54-wait" style="width:16px;height:16px"><i></i></span>'], ['FSRS против SM-2', ic('message-circle')]].map(([x, m, c]) => `<button type="button" class="sd-row" ${c ? 'aria-current="true"' : ''}>${m}<span class="t">${x}</span></button>`).join('')}<div class="sd-group">Last week</div>${['Что измерял Эббингауз', 'Сон и консолидация', 'Карточки по главе 3', 'Чем плохо перечитывание'].map((x) => `<button type="button" class="sd-row">${ic('message-circle')}<span class="t">${x}</span></button>`).join('')}</div>`;
export const cmp = (ph = 'Ask your library · @ to reference · / for tools', state = 'idle', go = 'arrow-up') => `<div class="cmp" data-state="${state}"><textarea class="cmp__field" rows="1" placeholder="${ph}" aria-label="Message"></textarea><div class="cmp__bar">${ib('plus', 'Add a material or file', 'sm')}<button type="button" class="cmp-focus">${ic('focus')}<span>All library</span></button><button type="button" class="cmp-skills">${ic('wrench')}<span>Tools</span></button><span class="sp"></span><button type="button" class="pk-btn">${mark('codex')}<span class="pk-btn__m">6.2-Sol</span><span class="pk-btn__e">High</span>${ic('chevron-down')}</button><button type="button" class="cmp-go" aria-label="Send">${ic(go)}</button></div></div>`;
