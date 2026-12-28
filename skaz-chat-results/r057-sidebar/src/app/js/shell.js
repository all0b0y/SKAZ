/* Sidebar, bottom card, vault menu, wordmark, recorder: what stays on screen on every page. */
const SECTIONS = [['materials', 'library', 'Materials'], ['wiki', 'book-open', 'Wiki'], ['graph', 'graph', 'Graph'], ['explore', 'compass', 'Explore'], ['study', 'layers', 'Study']];
const EXTRA = { chats: ['chats', 'message-circle', 'Chats'], notifications: ['notifications', 'bell', 'Notifications'], settings: ['settings', 'settings', 'Settings'] };
const dueTotal = () => DECKS.reduce((n, d) => n + d.due, 0);
const unread = () => NOTICES.filter((n) => !n.done && (n.section === 'decisions' || n.unread)).length;
const waiting = () => FINDINGS.filter((f) => !f.done).length;
const SCOUNT = { materials: () => MATERIALS.length, wiki: () => WIKI.length, graph: () => '', explore: () => waiting(), study: () => dueTotal() };
const chatIcon = (c) => (c.state === 'answering' ? spin() : c.state === 'waiting' ? waitDot() : 'message-circle');
const chatWhen = (c) => (c.state === 'answering' ? '<span class="state">Working</span>' : c.state === 'waiting' ? '<span class="state">Needs you</span>' : ago(dateOf(c.days)) === 'Today' ? 'Today' : ago(dateOf(c.days)));

/* the folder that is open in the sidebar: Chats and Graph share it */
let openFolder = 'climate', foldOpen = true;
function folderTree() {
  const mats = MATERIALS.filter((m) => m.folder_id === openFolder).slice(0, 3);
  return lbl('Open folder', `<button class="ib" aria-label="Choose folder" title="Choose folder" data-act="folder-pop">${ic('ellipsis')}</button>`) + `<div class="hl-list"><span class="hl off" data-keep></span>
    <button class="row fold" aria-expanded="${foldOpen}" data-act="fold">${ic('folder-open')}<span class="t">${folderName(openFolder)}</span>${ic('chevron-down', 'chev')}</button>
    <div class="tree"><div><ul>${mats.map((m) => `<li>${row({ icon: KIND[m.kind][0], text: m.title, right: m.size, to: `materials?m=${m.id}` })}</li>`).join('')}
      <li>${row({ icon: 'sparkles', text: 'Ask this folder', act: 'ask-folder' })}</li></ul></div></div></div>`;
}
ACT.fold = () => { foldOpen = !foldOpen; draw(); };
ACT['folder-pop'] = (el) => openPop(el, () => FOLDERS.map((f) => mi(f.id === openFolder ? 'folder-open' : 'folder', f.name, 'folder-open', `data-v="${f.id}"`, f.id === openFolder ? okMark : `<span class="n">${MATERIALS.filter((m) => m.folder_id === f.id).length}</span>`)).join('')
  + sepLine + mi('folder-plus', 'New folder…', 'folder-new'), { key: 'folders', label: 'Folders' });
ACT['folder-open'] = (el) => { openFolder = el.dataset.v; closePop(); if (route.s === 'graph') graphReset(); draw(); };
ACT['ask-folder'] = () => { focusState.mode = 'library'; focusState.only = [{ kind: 'folder', id: openFolder, title: folderName(openFolder) }]; go('chats'); after(() => $('#cmp-field')?.focus()); };
ACT['folder-new'] = () => { UI.pop = null; let name = ''; INPUT['folder-name'] = (v) => { name = v; };
  ACT['folder-save'] = () => { if (!name.trim()) return; const id = uid('f'); FOLDERS.splice(-1, 0, { id, name: name.trim() }); call('POST', '/kb/folders', { name: name.trim() }); closeDialog(); toast(`Folder «${name.trim()}» created`, 'ok'); if (route.s === 'materials') go('materials', { f: id }); };
  openDialog('New folder', () => '<h3>New folder</h3><form data-act="folder-save"><label class="field wide"><input data-in="folder-name" data-focus placeholder="Name" aria-label="Folder name" maxlength="120"></label><div class="dlg-foot"><span class="sp"></span><button type="button" class="btn ghost" data-act="dlg-close">Cancel</button><button class="btn fill">Create</button></div></form>', { cls: 'small' }); };

function drawSidebar(page, p) {
  const s = route.s, n = unread();
  morph($('#nav'), '<span class="hl off" data-keep></span>' + SECTIONS.map(([id, i, l]) => row({ icon: i, text: l, to: id, cur: s === id, right: id === 'study' ? (dueTotal() ? `<span class="due">${dueTotal()}</span>` : '') : SCOUNT[id]() })).join(''));
  $('#bell .dot').hidden = !n; $('#bell').title = n ? `Notifications · ${n} new` : 'Notifications';
  $('#bell').toggleAttribute('aria-current', s === 'notifications');
  const mid = $('#mid'), key = page.midKey || s;
  if (mid.dataset.for !== key) { mid.dataset.for = key; mid.scrollTop = 0; mid.innerHTML = ''; mid.classList.remove('swap'); void mid.offsetWidth; mid.classList.add('swap'); }
  morph(mid, page.mid(p));
  morph($('#bc'), bottomCard());
  const working = CHATS.filter((c) => c.state === 'answering').length;
  const ri = (icon, label, small, attrs, cur, more = '') => `<button class="ri" ${attrs}${cur ? ' aria-current="page"' : ''} aria-label="${label}">${ic(icon)}${more}<span class="lab">${ic(icon)}${label}${small ? ` <small>${small}</small>` : ''}</span></button>`;
  morph($('#rail'), `<div class="lights" aria-hidden="true"><i></i><i></i><i></i></div>
    <button class="ri box" data-act="side" aria-label="Open panel">${ic('panel-left')}<span class="lab">${ic('panel-left')}Open panel <small>⌘\\</small></span></button>
    <button class="ri fill" data-go="chats" aria-label="New chat">${ic('square-pen')}<span class="lab">${ic('square-pen')}New chat <small>⌘N</small></span></button>
    ${ri('search', 'Search or ask', '⌘K', 'data-act="palette"')}<span class="rrule"></span>
    ${ri('message-circle', 'Chats', working ? `${working} working` : '', `data-go="chats?c=${CHATS[0].id}"`, s === 'chats', working ? spin() : '')}
    ${SECTIONS.map(([id, i, l]) => ri(i, l, id === 'study' ? `${dueTotal()} due` : SCOUNT[id](), `data-go="${id}"`, s === id, id === 'explore' && run.state === 'running' ? spin() : '')).join('')}
    ${ri('bell', 'Notifications', n ? `${n} new` : '', 'data-go="notifications"', s === 'notifications', n ? '<span class="dot"></span>' : '')}
    <span class="rsp"></span>${ri('settings', 'Settings', '⌘,', 'data-go="settings"', s === 'settings')}`);
}
/* One search field for new sources, in the same place on every page. While a search runs, its progress is under the field. */
let bcQuery = '';
function bottomCard() {
  const live = run.state === 'running' || run.state === 'paused';
  return `<form class="bc" data-act="bc-find"><label class="bc-search">${ic('compass')}<input placeholder="Find new sources about…" aria-label="Find new sources about" data-in="bc" value="${esc(bcQuery)}"><kbd>⏎</kbd></label>
    ${live ? `<button type="button" class="bc-run" data-go="explore?tab=how">${run.state === 'running' ? spin() : `<span class="gw">${ic('pause')}</span>`}<span class="t">${run.state === 'running' ? 'Searching' : 'Paused'} «${esc(run.q)}»</span><span class="n">${run.done} / ${run.total}</span>${ic('chevron-right')}</button>` : ''}</form>`;
}
INPUT.bc = (v) => { bcQuery = v; };
ACT['bc-find'] = () => { if (bcQuery.trim()) { startRun(bcQuery.trim()); bcQuery = ''; $('.bc-search input').value = ''; } go('explore', { tab: 'how' }); };

ACT.side = () => { const next = root.dataset.side === 'open' ? 'closed' : 'open'; if (narrow.matches) { sideHere = next; applyLook(); draw(); } else setLook({ side: next }); };
ACT.palette = () => openPalette();
ACT.vault = (el) => openPop(el, () => mi('settings', 'Settings', 'vault-go', 'data-v="ai"', '<kbd>⌘ ,</kbd>') + mi('palette', 'Appearance', 'vault-go', 'data-v="look"') + mi('hard-drive', 'Storage', 'vault-go', 'data-v="storage"', '<span class="n">2.4 GB</span>')
  + sepLine + mi(isDark() ? 'sun' : 'moon', isDark() ? 'Light theme' : 'Dark theme', 'vault-theme') + mi('folder', 'Open another vault…', 'welcome'), { key: 'vault', label: 'Vault' });
ACT['vault-go'] = (el) => { closePop(); go('settings', { tab: el.dataset.v }); };
ACT['vault-theme'] = () => { UI.pop = null; setLook({ theme: isDark() ? 'light' : 'dark' }); };

/* ---------------------------------------------------------------- recorder: a button in the top bar, a pill while it runs */
const rec = { on: false, paused: false, s: 0, folder: 'inbox', timer: 0 };
function recorderSlot() {
  if (!rec.on) return `<span class="recs" data-k="rec"><button class="ib sm" data-act="rec-opts" aria-label="Record" title="Record a lecture or a meeting">${ic('mic')}</button></span>`;
  return `<span class="recs on" data-k="rec"${rec.paused ? ' data-paused' : ''}><button class="rec-t" data-act="rec-opts" title="Goes to «${folderName(rec.folder)}»"><i></i><span class="tnum">${mmss(rec.s)}</span></button>
    <button class="ib sm" data-act="rec-pause" aria-label="${rec.paused ? 'Resume' : 'Pause'}" title="${rec.paused ? 'Resume' : 'Pause'}">${ic(rec.paused ? 'mic' : 'pause')}</button><button class="ib sm" data-act="rec-stop" aria-label="Stop and save" title="Stop and save">${ic('circle-stop')}</button></span>`;
}
ACT['rec-opts'] = (el) => openPop(el, () => `<div class="pop-h"><b>${rec.on ? 'Recording' : 'Record'}</b><small>${rec.on ? 'The text appears in the material as you speak' : 'Speech becomes a material with timestamps'}</small></div>
  <div class="pop-l">Save to</div>${FOLDERS.map((f) => mi(f.id === rec.folder ? 'folder-open' : 'folder', f.name, 'rec-folder', `data-v="${f.id}"`, f.id === rec.folder ? okMark : '')).join('')}${sepLine}
  <div class="pop-r"><span>Computer audio<small>Together with the microphone</small></span>${sw(SET['system-audio'], 'set-sw', 'Computer audio', 'data-v="system-audio"')}</div>
  ${rec.on ? '' : `<button class="btn fill wide" data-act="rec-start">${ic('mic')}Start recording</button>`}`, { key: 'rec', align: 'end', label: 'Recording options', cls: 'w280', role: 'dialog' });
ACT['rec-folder'] = (el) => { rec.folder = el.dataset.v; if (rec.on) toast(`This recording now goes to «${folderName(rec.folder)}»`); draw(); };
ACT['rec-start'] = () => { call('POST', '/kb/recordings', { folder_id: rec.folder }); Object.assign(rec, { on: true, paused: false, s: 0 }); UI.pop = null; clearInterval(rec.timer); rec.timer = setInterval(() => { if (!rec.paused) { rec.s++; draw(); } }, 1000); toast(`Recording into «${folderName(rec.folder)}»`); };
ACT['rec-pause'] = () => { rec.paused = !rec.paused; if (rec.paused) call('POST', '/kb/recordings/now/pause'); else call('POST', '/kb/recordings/now/resume'); draw(); };
ACT['rec-stop'] = () => {
  clearInterval(rec.timer); rec.on = false; call('POST', '/kb/recordings/now/stop');
  const m = M(uid('rec'), 'Recording, December 21', 'audio', rec.folder, 'You', 2026, `${Math.max(1, Math.round(rec.s / 60))} min`, null, 0, 'Recording', { duration: Math.max(rec.s, 20), fragments: [{ id: uid('fr'), seg: 1, role: 't', text: 'The mockup has no microphone, so there is no speech here. In the app this is where the transcript starts.', start: 0, speaker: 'You' }] });
  MATERIALS.unshift(m); toast('Recording saved', 'ok', ['Open', () => go('materials', { m: m.id })]);
};

/* ---------------------------------------------------------------- pixel wordmark and butterfly */
const GLYPH = { S: ['.###.', '#...#', '#....', '.###.', '....#', '#...#', '.###.'], K: ['#...#', '#..#.', '#.#..', '##...', '#.#..', '#..#.', '#...#'],
  A: ['.###.', '#...#', '#...#', '#####', '#...#', '#...#', '#...#'], Z: ['#####', '....#', '...#.', '..#..', '.#...', '#....', '#####'] };
function wordmark() {
  const svg = $('#wm'), step = 4, cell = 3.3; let x0 = 0, k = 0, out = '';
  for (const ch of 'SKAZ') {
    GLYPH[ch].forEach((line, y) => [...line].forEach((c, x) => { if (c === '#') out += `<rect x="${(x0 + x) * step}" y="${y * step}" width="${cell}" height="${cell}" rx=".7" fill="currentColor" opacity="${(.72 + rand(++k) * .28).toFixed(2)}" data-n="${k}"/>`; }));
    x0 += 6;
  }
  svg.innerHTML = out; svg.setAttribute('viewBox', `0 0 ${(x0 - 1) * step - (step - cell)} ${7 * step - (step - cell)}`);
  svg.addEventListener('click', () => {
    if (svg.classList.contains('scatter')) return;
    svg.classList.add('scatter');
    $$('rect', svg).forEach((r) => { const a = rand(+r.dataset.n + 7) * Math.PI * 2, d = 18 + rand(+r.dataset.n + 3) * 34; r.style.translate = `${(Math.cos(a) * d).toFixed(1)}px ${(Math.sin(a) * d - 10).toFixed(1)}px`; r.style.opacity = '0'; });
    setTimeout(() => { svg.classList.remove('scatter'); $$('rect', svg).forEach((r) => { r.style.translate = ''; r.style.opacity = ''; }); }, 560);
  });
  const rows = ['##...##', '###.###', '.#####.', '...#...', '.##.##.', '##...##']; let fly = '', q = 40;
  rows.forEach((line, y) => [...line].forEach((c, x) => { if (c === '#') fly += `<rect x="${x}" y="${y}" width=".86" height=".86" rx=".15" fill="#6f8096" opacity="${(.6 + rand(++q) * .4).toFixed(2)}"/>`; }));
  $$('.fly').forEach((s) => { s.innerHTML = fly; });
}
