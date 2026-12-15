// R053 src/js/shell.js · keep the template and its rail behavior. React owns
// the contents of the slots. Only static attributes are interpolated at boot.
import { $, $$, ic } from './core';
const SK = { S:{ s:'chats', motion:'full' } };
const D = {unread:0};
  const RAIL = [
    ['chats', 'message-circle', 'Chats'], ['materials', 'library', 'Materials'], ['wiki', 'book-open', 'Wiki'],
    ['explore', 'compass', 'Explore'], ['study', 'layers', 'Study'], ['notifications', 'bell', 'Notifications'],
  ];
  const railItem = (id, i, l, hint = '') => `<button class="kb-rail__item" data-act="go" data-to="${id}" aria-label="${l}"
      ${id === SK.S.s ? 'aria-current="page"' : ''} data-rail="${id}">${ic(i)}
      <span class="kb-rail__label">${ic(i)}${l}${hint ? `<span class="kb-rail__hint">${hint}</span>` : ''}</span>
      ${id === 'notifications' && D.unread ? `<span class="kb-badge">${D.unread}</span>` : ''}
      ${id === 'chats' ? '<span class="kb-wait" hidden></span>' : ''}
    </button>`;
  function railHTML() {
    return RAIL.map(([id, i, l]) => railItem(id, i, l, id === 'notifications' && D.unread ? `${D.unread} new` : '')).join('')
      + `<span class="kb-rail__sp"></span>${railItem('settings', 'settings', 'Settings', '⌘,')}<span class="kb-rail__mark" aria-hidden="true"></span>`;
  }
  /* labels slide out after a short rest, like 0.4.2 */
  function wireRail(rail) {
    let t = 0;
    rail.addEventListener('pointerover', (e) => {
      const item = e.target.closest('.kb-rail__item');
      if (!item || e.pointerType === 'touch') {return;}
      clearTimeout(t);
      t = setTimeout(() => {
        $$('.kb-rail__item[data-labelled]', rail).forEach((x) => x.removeAttribute('data-labelled'));
        item.setAttribute('data-labelled', '');
      }, 300);
    });
    rail.addEventListener('pointerleave', () => { clearTimeout(t); $$('[data-labelled]', rail).forEach((x) => x.removeAttribute('data-labelled')); });
    rail.addEventListener('focusin', (e) => { const item = e.target.closest('.kb-rail__item'); item?.setAttribute('data-labelled', ''); });
    rail.addEventListener('focusout', () => $$('[data-labelled]', rail).forEach((x) => x.removeAttribute('data-labelled')));
  }
  function moveMark() {
    const rail = $('.kb-rail'), mark = $('.kb-rail__mark', rail), cur = $(`.kb-rail__item[data-rail="${SK.S.s}"]`, rail);
    if (mark && cur) { mark.style.top = `${cur.offsetTop}px`; mark.style.opacity = '1'; }
    else if (mark) {mark.style.opacity = '0';}
    // r050: Settings sits at the bottom of the rail, so the mark follows when the window changes height
    if (rail && !rail._markRO && 'ResizeObserver' in window) { rail._markRO = new ResizeObserver(() => moveMark()); rail._markRO.observe(rail); }
  }
  function titlebarHTML() {
    return `<div class="kb-lights" aria-hidden="true"><i></i><i></i><i></i></div>
      <button class="ib" data-act="side-toggle" data-tip="Panel" data-tip-pos="below" aria-label="Toggle panel">${ic('panel-left')}</button>
      <div class="kb-titlebar__mid" id="tb-mid"></div>
      <div class="kb-titlebar__right">
        <button class="kb-find" data-act="palette" aria-label="Search or ask (⌘K)">${ic('search')}<span>Search or ask</span><kbd>⌘K</kbd></button>
        <div class="kb-rec" id="kb-rec"></div>
        <button class="btn sm pill kb-addmat" data-act="add-material">${ic('plus')}Material</button>
      </div>`;
  }
  function frame() {
    return `<div class="kb-app" data-motion="${SK.S.motion}" data-side="open" data-aside="closed">
      <header class="kb-titlebar">${titlebarHTML()}</header>
      <div class="kb-body">
        <nav class="kb-rail" aria-label="Sections">${railHTML()}</nav>
        <aside class="kb-side" aria-label="Panel"><div class="kb-side__in"></div></aside>
        <main class="kb-main"><div class="view"></div></main>
        <aside class="kb-aside" aria-label="Reader"><div class="kb-aside__sheet"></div></aside>
      </div>
    </div>`;
  }
  SK.shell = {
    waiting(on) { const w = $('.kb-rail .kb-wait'); if (w) {w.hidden = !on;} },
  };

export function mount(app) {
  app.innerHTML = frame();
  wireRail($('.kb-rail'));
  moveMark();
}
export function activate(section,ready,unread) {
  SK.S.s = section;
  const rail = $('.kb-rail');
  for(const item of $$('[data-rail]',rail)){
    item.disabled=!ready;
    if(item.dataset.rail === section) {item.setAttribute('aria-current','page');}
    else {item.removeAttribute('aria-current');}
  }
  for(const item of $$('.kb-titlebar .kb-find,.kb-titlebar .kb-addmat')) {item.disabled=!ready;}
  const item=$('[data-rail="notifications"]',rail);
  if(D.unread!==unread) {
    D.unread=unread;
    const template=document.createElement('template');
    template.innerHTML=railItem('notifications','bell','Notifications',unread ? unread+' new' : '');
    item.replaceChildren(...template.content.firstElementChild.childNodes);
  }
  moveMark();
}
export const waiting=SK.shell.waiting;
