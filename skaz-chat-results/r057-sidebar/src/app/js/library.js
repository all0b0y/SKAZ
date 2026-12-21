/* Materials, the reader, Wiki and Graph. App: materials/index.tsx + Views.tsx, reader/*, wiki/*, graph/*. */
const docRef = (id) => refOf('material', id);
const pagesCiting = (id) => WIKI.filter((p) => p.blocks.some((b) => b.citations.some((c) => c.material_id === id)));
const decksFrom = (id) => DECKS.filter((d) => d.from.includes(id));
const srcCount = (p) => new Set(p.blocks.flatMap((b) => b.citations.map((c) => c.material_id))).size;
const mstat = (m) => (m.status === 'processing' ? status('accent', `Reading · ${m.progress}%`) : m.status === 'attention' ? status('warn', 'Needs a look') : m.status === 'failed' ? status('bad', 'Failed') : '');

/* ---------------------------------------------------------------- materials: list and shelf */
const mt = { q: '', kind: '', from: '', to: '', undated: true, sort: 'added', view: 'list', cur: 'stern', anchor: '' };
const STATUSES = [['processing', 'loader-circle', 'Processing'], ['attention', 'triangle-alert', 'Needs a look'], ['failed', 'circle-x', 'Failed']];
const SORTS = [['added', 'Recently added'], ['title', 'Title'], ['year', 'Year'], ['read', 'Reading']];
function materialRows(p) {
  const q = mt.q.trim().toLowerCase();
  const rows = MATERIALS.filter((m) => (!p.f || m.folder_id === p.f) && (!p.st || m.status === p.st) && (!q || (m.title + ' ' + m.by).toLowerCase().includes(q)) && (!mt.kind || m.kind === mt.kind)
    && (m.year ? (!mt.from || m.year >= +mt.from) && (!mt.to || m.year <= +mt.to) : mt.undated || (!mt.from && !mt.to)));
  const by = { added: (a, b) => b.created_at - a.created_at, title: (a, b) => a.title.localeCompare(b.title), year: (a, b) => (b.year ?? 0) - (a.year ?? 0), read: (a, b) => (b.read ?? -1) - (a.read ?? -1) }[mt.sort];
  return rows.sort(by);
}
const filtered = () => mt.q || mt.kind || mt.from || mt.to;
const yearLabel = () => (mt.from && mt.to ? `${mt.from}–${mt.to}` : mt.from ? `Since ${mt.from}` : mt.to ? `Until ${mt.to}` : 'Any year');
const curMaterial = (rows) => rows.find((m) => m.id === mt.cur) || rows[0];
const isSel = (m, cur) => (UI.sel.size > 1 ? UI.sel.has(m.id) : m === cur);
function materialsMid(p) {
  const at = p.m ? matById(p.m)?.folder_id : p.f, n = (f) => MATERIALS.filter((m) => m.folder_id === f).length;
  return `<label class="sfield">${ic('search')}<input data-in="mq" value="${esc(mt.q)}" placeholder="Search materials" aria-label="Search materials"></label>`
    + lbl('Folders', `<button class="ib" aria-label="New folder" title="New folder" data-act="folder-new">${ic('plus')}</button>`)
    + list(row({ icon: 'library', text: 'All', right: MATERIALS.length, to: 'materials', cur: !at && !p.st }) + FOLDERS.map((f) => row({ icon: at === f.id && !p.st ? 'folder-open' : 'folder', text: f.name, right: n(f.id), to: `materials?f=${f.id}`, cur: at === f.id && !p.st, data: `data-ctx="folder" data-id="${f.id}"` })).join(''))
    + lbl('Status') + list(STATUSES.map(([id, i, l]) => row({ icon: i, text: l, right: MATERIALS.filter((m) => m.status === id).length || '', to: `materials?st=${id}`, cur: p.st === id })).join(''));
}
INPUT.mq = (v) => { mt.q = v; if (route.p.m) go('materials'); else draw(); };
CTX.folder = (el, at) => { const id = el.dataset.id; if (id === 'inbox') return; openPop(at, () => mi('pencil', 'Rename', 'folder-rename', `data-id="${id}"`) + mi('sparkles', 'Ask this folder', 'folder-ask', `data-id="${id}"`) + sepLine + miBad('trash-2', 'Delete folder', 'folder-delete', `data-id="${id}"`), { label: 'Folder' }); };
ACT['folder-ask'] = (el) => { openFolder = el.dataset.id; UI.pop = null; ACT['ask-folder'](); };
ACT['folder-rename'] = (el) => { const f = FOLDERS.find((x) => x.id === el.dataset.id); let v = f.name; UI.pop = null; INPUT['folder-name'] = (x) => { v = x; }; ACT['folder-save'] = () => { if (v.trim()) { f.name = v.trim(); call('PATCH', `/kb/folders/${f.id}`, { name: f.name }); } closeDialog(); };
  openDialog('Rename folder', () => `<h3>Rename folder</h3><form data-act="folder-save"><label class="field wide"><input data-in="folder-name" data-focus value="${esc(f.name)}" aria-label="Folder name" maxlength="120"></label><div class="dlg-foot"><span class="sp"></span><button type="button" class="btn ghost" data-act="dlg-close">Cancel</button><button class="btn fill">Rename</button></div></form>`, { cls: 'small' }); };
ACT['folder-delete'] = (el) => { const f = FOLDERS.find((x) => x.id === el.dataset.id), inside = MATERIALS.filter((m) => m.folder_id === f.id);
  confirmBox({ title: `Delete «${f.name}»?`, text: `${inside.length ? `${plural(inside.length, 'material moves', 'materials move')} to Inbox.` : 'The folder is empty.'} Nothing in the wiki changes.`, action: 'Delete folder', danger: true, run: () => { call('DELETE', `/kb/folders/${f.id}`); inside.forEach((m) => { m.folder_id = 'inbox'; }); FOLDERS.splice(FOLDERS.indexOf(f), 1); if (openFolder === f.id) openFolder = 'inbox'; go('materials'); toast('Folder deleted'); } }); };

const readingNow = (rows) => rows.filter((m) => m.status === 'processing');
function materialsView(p) {
  const rows = materialRows(p), cur = curMaterial(rows), busy = p.st === 'processing' ? [] : readingNow(rows);
  const tools = `<div class="tools-row">${pick('m-year', '', yearLabel(), 'm-year')}${pick('m-kind', 'Kind', mt.kind ? KIND[mt.kind][1] : 'All', 'm-kind')}${filtered() ? '<button class="btn ghost sm" data-act="m-clear">Clear</button>' : ''}
    <span class="sp"></span>${pick('m-sort', 'Sort', SORTS.find((s) => s[0] === mt.sort)[1], 'm-sort')}${seg([['list', 'List', 'list'], ['shelf', 'Shelf', 'layout-grid']], mt.view, 'm-view', 'View')}</div>`;
  const table = () => `<div class="hl-list"><span class="hl off" data-keep></span><table class="tbl" role="grid" aria-label="Materials"><thead><tr><th>Material</th><th>Size</th><th>Reading</th><th class="num">Wiki</th><th>Added</th></tr></thead><tbody>
    ${rows.map((m) => `<tr data-k="m-${m.id}" data-act="m-pick" data-dbl="m-open" data-ctx="material" data-id="${m.id}"${isSel(m, cur) ? ' aria-selected="true"' : ''}><td><div class="cell">${ic(KIND[m.kind][0])}<span class="tx"><span class="tl"><b>${esc(m.title)}</b>${mstat(m)}</span><small>${esc(m.by)} · ${m.year ?? 'No date'}</small></span></div></td>
      <td class="t-meta">${m.size}</td><td>${readCell(m.read)}</td><td class="num">${pagesCiting(m.id).length || '—'}</td><td class="t-meta">${ago(m.created_at)}</td></tr>`).join('')}</tbody></table></div>`;
  const shelf = () => `<div class="shelf">${rows.map((m) => `<button class="book" data-k="m-${m.id}" data-act="m-pick" data-dbl="m-open" data-ctx="material" data-id="${m.id}"${isSel(m, cur) ? ' aria-selected="true"' : ''}>${cover(m)}<b>${esc(m.title)}</b><small>${m.status === 'ready' ? `${esc(m.by)} · ${m.year ?? 'No date'}` : mstat(m)}</small></button>`).join('')}</div>`;
  const none = filtered() ? empty(4, 'Nothing matches', 'No material here fits the search and the filters.', '<button class="btn line" data-act="m-clear">Clear filters</button>')
    : p.st ? empty(2, p.st === 'failed' ? 'Nothing failed' : p.st === 'attention' ? 'Nothing needs a look' : 'Nothing is being read', 'When something does, it shows up here.') : empty(7, 'An empty folder', 'Drop files here or paste a link. SKAZ reads them and keeps every page number and timestamp.', `<button class="btn fill" data-act="intake">${ic('plus')}Add material</button>`);
  return `<div class="view mt${cur && !(UI.sel.size > 1) ? '' : ' solo'}" data-k="mt-${p.f || p.st || 'all'}"><div class="pg" data-scroll><div class="pg-in">${tools}
    ${busy.length ? `<section class="card busy"><div class="h">SKAZ is reading<span class="note">${plural(busy.length, 'material', 'materials')}</span></div>${busy.map((m) => `<div class="busy-r" data-k="b-${m.id}">${ic(KIND[m.kind][0])}<span class="t">${esc(m.title)}</span><span class="t-meta">${m.step}</span>${meter(m.progress)}<button class="ib sm" data-act="m-stop" data-id="${m.id}" title="Stop reading" aria-label="Stop reading">${ic('x')}</button></div>`).join('')}</section>` : ''}
    ${rows.length ? (mt.view === 'list' ? table() : shelf()) : none}</div></div>
    ${UI.sel.size > 1 ? `<div class="bulk" role="toolbar" aria-label="Selected materials"><b class="tnum">${UI.sel.size} selected</b><button class="btn ghost sm" data-act="bulk-ask">${ic('sparkles')}Ask</button><button class="btn ghost sm" data-act="bulk-move" aria-haspopup="menu">${ic('folder')}Move</button><button class="btn ghost sm" data-act="bulk-cards">${ic('layers')}Make cards</button><button class="btn ghost sm bad" data-act="bulk-del">${ic('trash-2')}Delete</button><button class="ib sm" data-act="bulk-clear" aria-label="Clear selection">${ic('x')}</button></div>` : cur ? inspector(cur) : ''}</div>`;
}
/* A cover is the page itself, small: its first lines, or the shape of the recording. */
function cover(m) {
  const n = [...m.id].reduce((a, c) => a + c.charCodeAt(0), 0);
  if (m.kind === 'video' || m.kind === 'audio') return `<span class="cov wave">${Array.from({ length: 22 }, (_, i) => `<i style="height:${Math.round(12 + rand(n + i) * 62)}%"></i>`).join('')}<em>${m.size}</em></span>`;
  if (m.kind === 'image') return `<span class="cov">${priceChart(true)}</span>`;
  return `<span class="cov page"><strong>${esc(clip(m.title, 44))}</strong>${Array.from({ length: 7 }, (_, i) => `<i style="width:${Math.round(56 + rand(n + i) * 40)}%"></i>`).join('')}<em>${m.size}</em></span>`;
}
function inspector(m) {
  const cites = pagesCiting(m.id), decks = decksFrom(m.id), ok = m.status !== 'failed';
  return `<aside class="insp" aria-label="Selected material" data-k="insp-${m.id}"><div class="insp-in"><h3>${esc(m.title)}</h3><p class="by">${esc(m.by)}</p>
    <div class="acts"><button class="btn fill sm" data-go="materials?m=${m.id}">Open</button>${ok ? `<button class="btn line sm" data-act="m-ask" data-id="${m.id}">${ic('sparkles')}Ask</button><button class="btn line sm" data-act="m-cards" data-id="${m.id}">Make cards</button>` : ''}</div>
    <dl class="kv"><dt>Kind</dt><dd>${KIND[m.kind][1]} · ${m.size}</dd><dt>Source</dt><dd><span class="ell" title="${esc(m.source)}">${esc(m.source)}</span></dd><dt>Published</dt><dd><button class="pk sm" data-act="m-pub" data-id="${m.id}">${m.year ?? 'Set a date'}</button></dd>
      ${ok ? `<dt>Reading</dt><dd>${m.status === 'processing' ? mstat(m) : readCell(m.read)}</dd>` : `<dt>Status</dt><dd>${mstat(m)}</dd>`}<dt>Added</dt><dd>${ago(m.created_at)}</dd><dt>Folder</dt><dd>${pick('mv-' + m.id, '', folderName(m.folder_id), 'm-move', `data-id="${m.id}"`, true)}</dd></dl>
    ${cites.length ? `<div class="lbl">In the wiki<span class="sp"></span><span class="n">${cites.length}</span></div>${list(cites.map((p) => row({ icon: PKIND[p.kind][0], text: p.title, to: `wiki?p=${p.id}`, title: PKIND[p.kind][1] })).join(''))}` : ok ? '<div class="lbl">In the wiki</div><p class="by">No page cites it yet.</p>' : ''}
    ${decks.length ? lbl('Study') + list(decks.map((d) => row({ icon: 'layers', text: d.title, to: `study?d=${d.id}`, title: 'Deck' })).join('')) : ''}</div></aside>`;
}
ACT['m-pick'] = (el, e) => {
  const id = el.dataset.id, rows = materialRows(route.p).map((m) => m.id);
  if (e.shiftKey && mt.cur) { const [a, b] = [rows.indexOf(mt.cur), rows.indexOf(id)].sort((x, y) => x - y); UI.sel = new Set(rows.slice(a, b + 1)); }
  else if (e.metaKey || e.ctrlKey) { if (!UI.sel.size) UI.sel.add(mt.cur); UI.sel.has(id) ? UI.sel.delete(id) : UI.sel.add(id); if (UI.sel.size === 1) { [mt.cur] = UI.sel; UI.sel.clear(); } }
  else { UI.sel.clear(); mt.cur = id; }
  draw();
};
ACT['m-open'] = (el) => go('materials', { m: el.dataset.id });
ACT['m-view'] = (el) => { mt.view = el.dataset.v; draw(); };
ACT['m-clear'] = () => { Object.assign(mt, { q: '', kind: '', from: '', to: '', undated: true }); draw(); };
ACT['m-sort'] = (el) => openPop(el, () => SORTS.map(([v, l]) => mi('arrow-down', l, 'm-sort-set', `data-v="${v}"`, v === mt.sort ? okMark : '')).join(''), { key: 'm-sort', align: 'end', label: 'Sort' });
ACT['m-sort-set'] = (el) => { mt.sort = el.dataset.v; closePop(); };
ACT['m-kind'] = (el) => openPop(el, () => mi('library', 'All', 'm-kind-set', 'data-v=""', mt.kind ? '' : okMark) + sepLine + Object.entries(KIND).filter(([k]) => MATERIALS.some((m) => m.kind === k)).map(([k, [i, l]]) => mi(i, l, 'm-kind-set', `data-v="${k}"`, k === mt.kind ? okMark : `<span class="n">${MATERIALS.filter((m) => m.kind === k).length}</span>`)).join(''), { key: 'm-kind', label: 'Kind' });
ACT['m-kind-set'] = (el) => { mt.kind = el.dataset.v; closePop(); };
/* years: the same popover filters materials and Explore */
function yearPop(st, key) {
  return () => `<div class="yr"><label class="field"><input data-in="yr" data-f="from" inputmode="numeric" maxlength="4" value="${st.from}" placeholder="From" aria-label="From year"></label><span>–</span><label class="field"><input data-in="yr" data-f="to" inputmode="numeric" maxlength="4" value="${st.to}" placeholder="To" aria-label="To year"></label></div>
    <div class="pop-c">${[['', '', 'Any year'], ['2021', '', 'Last 5 years'], ['2015', '', 'Since 2015'], ['', '2010', 'Until 2010']].map(([a, b, l]) => `<button class="chip" data-act="yr-set" data-a="${a}" data-b="${b}" aria-pressed="${st.from === a && st.to === b}">${l}</button>`).join('')}</div>
    ${sepLine}<div class="pop-r"><span>Without a date</span>${sw(st.undated, 'yr-und', 'Show items without a date')}</div>`;
}
let yearOf = mt;
INPUT.yr = (v, el) => { yearOf[el.dataset.f] = /^\d{4}$/.test(v) ? v : v === '' ? '' : yearOf[el.dataset.f]; draw(); };
ACT['yr-set'] = (el) => { yearOf.from = el.dataset.a; yearOf.to = el.dataset.b; const [a, b] = $$('[data-in="yr"]'); a.value = yearOf.from; b.value = yearOf.to; draw(); };
ACT['yr-und'] = () => { yearOf.undated = !yearOf.undated; draw(); };
ACT['m-year'] = (el) => { yearOf = mt; openPop(el, yearPop(mt), { key: 'm-year', cls: 'w280', label: 'Year', role: 'dialog' }); };
ACT['m-ask'] = (el) => askAbout(docRef(el.dataset.id));
ACT['m-cards'] = (el) => openNewDeck([docRef(el.dataset.id)]);
const moveMenu = (ids) => () => FOLDERS.map((f) => mi('folder', f.name, 'm-move-to', `data-f="${f.id}" data-ids="${ids.join()}"`, ids.every((id) => matById(id).folder_id === f.id) ? okMark : '')).join('');
ACT['m-move'] = (el) => openPop(el, moveMenu([el.dataset.id]), { key: 'mv-' + el.dataset.id, align: 'end', label: 'Move to' });
ACT['bulk-move'] = (el) => openPop(el, moveMenu([...UI.sel]), { key: 'bulk', side: 'top', label: 'Move to' });
ACT['m-move-to'] = (el) => {
  const ids = el.dataset.ids.split(','), was = ids.map((id) => matById(id).folder_id); UI.pop = null;
  ids.forEach((id) => { matById(id).folder_id = el.dataset.f; call('PATCH', `/kb/paper/materials/${id}`, { folder_id: el.dataset.f }); }); UI.sel.clear();
  toast(`${ids.length > 1 ? `${ids.length} materials` : `«${clip(matById(ids[0]).title, 34)}»`} moved to «${folderName(el.dataset.f)}»`, 'ok', ['Undo', () => { ids.forEach((id, i) => { matById(id).folder_id = was[i]; }); draw(); }]);
};
ACT['bulk-clear'] = () => { UI.sel.clear(); draw(); };
ACT['bulk-ask'] = () => { const refs = [...UI.sel].map(docRef); askAbout(null); drafts.new.refs = refs; draw(); };
ACT['bulk-cards'] = () => openNewDeck([...UI.sel].map(docRef));
ACT['bulk-del'] = () => deleteMaterials([...UI.sel]);
CTX.material = (el, at) => { const id = el.dataset.id; if (UI.sel.size < 2) mt.cur = id; draw(); openPop(at, () => mi('book-open', 'Open', 'm-open', `data-id="${id}"`, '<kbd>⏎</kbd>') + mi('sparkles', 'Ask about it', 'm-ask', `data-id="${id}"`) + mi('layers', 'Make cards', 'm-cards', `data-id="${id}"`) + mi('refresh-cw', 'Read again', 'm-again', `data-id="${id}"`) + sepLine + miBad('trash-2', 'Delete…', 'm-delete', `data-id="${id}"`), { label: 'Material' }); };
ACT['m-delete'] = (el) => deleteMaterials([el.dataset.id]);
function deleteMaterials(ids) {
  call('POST', '/kb/paper/materials/delete-preview', { ids });
  const cites = new Set(ids.flatMap((id) => pagesCiting(id).map((p) => p.id))).size, decks = new Set(ids.flatMap((id) => decksFrom(id).map((d) => d.id))).size;
  confirmBox({ title: ids.length > 1 ? `Delete ${ids.length} materials?` : `Delete «${clip(matById(ids[0]).title, 40)}»?`, text: `The file, its text and highlights are removed. ${cites ? `${plural(cites, 'wiki page loses', 'wiki pages lose')} a source.` : 'No wiki page cites it.'}${decks ? ` ${plural(decks, 'deck keeps its cards', 'decks keep their cards')} without the source link.` : ''}`, action: 'Delete', danger: true,
    run: () => { call('POST', '/kb/paper/materials/delete-confirm', { ids }); for (const id of ids) MATERIALS.splice(MATERIALS.indexOf(matById(id)), 1); UI.sel.clear(); if (route.p.m) go('materials'); else draw(); toast(plural(ids.length, 'material deleted', 'materials deleted')); } });
}
/* reading moves on while you watch: the two materials in progress finish by themselves */
setInterval(() => { let moved = false; for (const m of MATERIALS) if (m.status === 'processing' && !document.hidden) { m.progress = Math.min(100, m.progress + 1); m.step = m.pages ? `Reading page ${Math.round(m.pages * m.progress / 100)} of ${m.pages}` : m.progress < 60 ? 'Reading the page' : 'Writing to the wiki'; if (m.progress === 100) { m.status = 'ready'; toast(`«${clip(m.title, 36)}» is ready`, 'ok', ['Open', () => go('materials', { m: m.id })]); } moved = true; } if (moved && ['materials'].includes(route.s) && !document.activeElement?.closest?.('.pop')) draw(); }, 3000);
ACT['m-stop'] = (el) => { const m = matById(el.dataset.id); m.status = 'attention'; m.step = ''; call('POST', `/kb/jobs/${m.id}/cancel`); toast('Reading stopped. The pages read so far are kept.', 'info', ['Continue', () => { m.status = 'processing'; draw(); }]); draw(); };
ACT['m-again'] = (el) => { const m = matById(el.dataset.id); UI.pop = null; Object.assign(m, { status: 'processing', progress: 2, step: 'Opening the file' }); call('POST', `/kb/materials/${m.id}/ingest`); toast('Reading it again'); draw(); };
ACT['m-pub'] = (el) => { const m = matById(el.dataset.id); let v = m.year ?? ''; INPUT.pub = (x) => { v = x; }; ACT['pub-save'] = () => { const y = parseInt(v, 10); m.year = y > 1400 && y < 2100 ? y : null; call('PUT', `/kb/materials/${m.id}/publication`, { year: m.year }); closeDialog(); };
  openDialog('Published', () => `<h3>Published</h3><p>The year is used for sorting and on the Explore map.</p><form data-act="pub-save"><label class="field wide"><input data-in="pub" data-focus inputmode="numeric" maxlength="4" value="${v}" placeholder="Year" aria-label="Year"></label><div class="dlg-foot"><span class="sp"></span><button type="button" class="btn ghost" data-act="dlg-close">Cancel</button><button class="btn fill">Save</button></div></form>`, { cls: 'small' }); };

/* ---------------------------------------------------------------- reader */
const rd = { zoom: 100, info: false, tab: 'text', play: false, t: 0, speed: 1, id: '', find: null };
const priceChart = (small) => { const v = [22, 18, 1, 23, 14, 15, 13, 7, 5, 6, 8, 6, 7, 16, 25, 25, 54, 81, 84, 65], x = (i) => 30 + i * 29, y = (n) => 170 - n * 1.7;
  return `<svg viewBox="0 0 600 200" role="img" aria-label="Sketch of a price line, 2005 to 2024" class="pchart">${small ? '' : [0, 40, 80].map((n) => `<line x1="30" x2="585" y1="${y(n)}" y2="${y(n)}"/><text x="22" y="${y(n) + 4}" text-anchor="end">${n}</text>`).join('') + [2005, 2010, 2015, 2020, 2024].map((yr) => `<text x="${x(yr - 2005)}" y="192" text-anchor="middle">${yr}</text>`).join('')}<path d="M${v.map((n, i) => `${x(i)} ${y(n)}`).join('L')}"/></svg>`; };
const marksOf = (m, seg) => (m.marks || []).filter((k) => k.seg === seg);
function markText(m, f) {
  let html = esc(f.text);
  for (const k of marksOf(m, f.seg)) html = html.replace(esc(k.text), `<mark data-act="mark" data-id="${k.id}"${k.note ? ' class="noted"' : ''}>${esc(k.text)}</mark>`);
  return html;
}
const media = (m) => m.kind === 'video' || m.kind === 'audio';
function readerTop(m) {
  const pages = m.pages && m.status !== 'failed', cur = Number(route.p.seg) ? segOf(m, route.p.seg)?.page : m.fragments[0]?.page;
  return crumb('materials', [{ t: folderName(m.folder_id), to: `materials?f=${m.folder_id}` }, { t: m.title, cls: 'late' }]) + '<span class="sp"></span>'
    + (m.status === 'failed' ? '' : `${rd.find !== null ? `<label class="field find">${ic('search')}<input data-in="rdfind" value="${esc(rd.find)}" placeholder="Find in this material" aria-label="Find in this material"></label>` : ''}
      <button class="ib sm" data-act="rd-find" title="Find" aria-label="Find in this material">${ic('search')}</button>${media(m) ? '' : `<button class="ib sm" data-act="rd-zoom" data-v="-10" aria-label="Smaller text" title="Smaller">${ic('minus')}</button><span class="tnum t-meta zoomn">${rd.zoom}%</span><button class="ib sm" data-act="rd-zoom" data-v="10" aria-label="Larger text" title="Larger">${ic('plus')}</button>`}
      ${pages ? `<span class="t-meta tnum pgn" id="pgn" data-keep>p. ${cur ?? 1} / ${m.pages}</span>` : ''}<button class="btn line sm" data-act="m-ask" data-id="${m.id}">${ic('sparkles')}Ask</button>`)
    + `<button class="ib sm" data-act="rd-info" aria-pressed="${rd.info}" title="About this material" aria-label="About this material">${ic('info')}</button>`;
}
function readerMid(m) {
  const heads = m.chapters ? m.chapters.map(([t, l]) => row({ icon: 'list', text: l, right: mmss(t), act: 'seek', data: `data-t="${t}"`, cur: rd.id === m.id && chapterAt(m) === l })) : m.fragments.filter((f) => f.role === 'h').map((f) => row({ icon: 'align-left', text: f.text, right: `${f.page}`, act: 'rd-to', data: `data-seg="${f.seg}"` }));
  const marks = m.marks || [], cites = pagesCiting(m.id);
  return `<div class="mid-h"><button class="ib sm" data-go="materials?f=${m.folder_id}" aria-label="Back to ${esc(folderName(m.folder_id))}">${ic('arrow-left')}</button><span class="t">${esc(folderName(m.folder_id))}</span></div>`
    + (heads.length ? lbl(m.chapters ? 'Chapters' : 'Contents') + list(heads.join('')) : '')
    + (marks.length ? lbl('Highlights', `<span class="n">${marks.length}</span>`) + list(marks.map((k) => row({ icon: k.note ? 'sticky-note' : 'highlighter', text: k.note || k.text, act: 'rd-to', data: `data-seg="${k.seg}"` })).join('')) : '')
    + (cites.length ? lbl('In the wiki', `<span class="n">${cites.length}</span>`) + list(cites.slice(0, 8).map((p) => row({ icon: PKIND[p.kind][0], text: p.title, to: `wiki?p=${p.id}` })).join('')) : '')
    + (m.status === 'failed' ? '' : `<div class="foot">Select text to highlight it, add a note or ask about it.</div>`);
}
function fragHTML(m, f, hot) {
  if (f.role === 't') return `<div class="say${hot ? ' hot' : ''}${rd.id === m.id && f === lineAt(m) ? ' now' : ''}" data-seg="${f.seg}" id="s${f.seg}"><button class="ts" data-act="seek" data-t="${f.start}">${mmss(f.start)}</button><p>${f.speaker ? `<b class="sp-n">${esc(f.speaker)}</b>` : ''}<span class="frag">${markText(m, f)}</span></p></div>`;
  if (f.role === 'h') return `<h2 data-seg="${f.seg}" id="s${f.seg}"${hot ? ' class="hot"' : ''}>${esc(f.text)}</h2>`;
  return `<p data-seg="${f.seg}" id="s${f.seg}" class="frag${hot ? ' hot' : ''}">${markText(m, f)}</p>`;
}
function pagesHTML(m, seg) {
  let page = null, out = '';
  for (const f of m.fragments) { if (m.pages && f.page !== page) { page = f.page; out += `<div class="pgbreak" data-page="${page}"><span>${m.kind === 'slides' ? 'Slide' : 'Page'} ${page}</span></div>`; } out += fragHTML(m, f, Number(seg) === f.seg); }
  return out;
}
const lineAt = (m) => m.fragments.filter((f) => f.start <= rd.t + .2).at(-1);
const chapterAt = (m) => (m.chapters || []).filter((c) => c[0] <= rd.t).at(-1)?.[1];
function readerView(m, p) {
  const side = rd.info ? inspector(m).replace('data-go="materials?m=' + m.id + '">Open', 'data-act="rd-info">Close') : '';
  if (m.status === 'failed') return `<div class="view mt solo" data-k="rd-${m.id}"><div class="pg"><div class="failed">${perch(6, { size: 15, cell: 6 })}<h3>SKAZ couldn’t read this file</h3><p>${esc(m.failure_reason)}</p><div class="acts"><button class="btn fill" data-act="m-again" data-id="${m.id}">Try again</button><button class="btn line" data-act="intake">Add the file instead</button><button class="btn ghost" data-act="m-delete" data-id="${m.id}">Remove</button></div></div></div></div>`;
  const head = `<header class="doc-h"><h1>${esc(m.title)}</h1><p>${esc(m.by)}${m.year ? ` · ${m.year}` : ''} · ${m.size}</p></header>`;
  const busy = m.status === 'processing' ? `<div class="note-line">${spin()}<span>${m.step}. You can already read what is done.</span>${meter(m.progress)}</div>` : m.status === 'attention' ? `<div class="note-line">${ic('triangle-alert')}<span>SKAZ wasn’t sure about parts of this. Check the text below against the original.</span><button class="btn line sm" data-act="m-ok" data-id="${m.id}">Looks right</button></div>` : '';
  let body;
  if (media(m)) {
    const tabs = [['text', 'Transcript', m.fragments.length], ['moments', 'Moments', (m.moments || []).length], ...(m.chapters ? [['chapters', 'Chapters', m.chapters.length]] : [])];
    const tabBody = { text: () => m.fragments.map((f) => fragHTML(m, f, Number(p.seg) === f.seg)).join(''),
      moments: () => ((m.moments || []).length ? list(m.moments.map((x) => `<div class="item"><button class="ts" data-act="seek" data-t="${x.t}">${mmss(x.t)}</button><span class="t"><b>${esc(x.text)}</b></span><button class="ib sm" data-act="moment-del" data-id="${x.id}" aria-label="Remove">${ic('x')}</button></div>`).join('')) : empty(9, 'No moments yet', 'Press M while you watch, and SKAZ keeps the time and the line that was said.')),
      chapters: () => list((m.chapters || []).map(([t, l]) => `<button class="item" data-act="seek" data-t="${t}"><span class="ts">${mmss(t)}</span><span class="t"><b>${l}</b></span>${chapterAt(m) === l ? '<span class="t-meta">Now</span>' : ''}</button>`).join('')) };
    body = `<div class="player" data-kind="${m.kind}">${m.kind === 'video' ? `<button class="screen" data-act="rd-play" aria-label="${rd.play ? 'Pause' : 'Play'}"><b>${esc(chapterAt(m) || m.title)}</b><small>The mockup has no video. The clock and the transcript are live.</small>${rd.play ? '' : `<i>${ic('play')}</i>`}</button>` : ''}
      <div class="pbar"><button class="ib" data-act="rd-play" aria-label="${rd.play ? 'Pause' : 'Play'}">${ic(rd.play ? 'pause' : 'play')}</button><span class="tnum">${mmss(rd.t)}</span><span class="scrub" data-act="scrub"><i style="width:${(rd.t / m.duration) * 100}%"></i>${(m.chapters || []).slice(1).map(([t]) => `<u style="left:${(t / m.duration) * 100}%"></u>`).join('')}${(m.moments || []).map((x) => `<em style="left:${(x.t / m.duration) * 100}%"></em>`).join('')}</span><span class="tnum t-meta">${mmss(m.duration)}</span>
        <button class="btn ghost sm tnum" data-act="rd-speed" title="Speed">${rd.speed}×</button><button class="btn line sm" data-act="moment" title="Keep this moment">${ic('bookmark')}Moment<kbd>M</kbd></button></div></div>
      <div class="tabs" role="tablist">${tabs.map(([v, l, n]) => `<button role="tab" aria-selected="${rd.tab === v}" data-act="rd-tab" data-v="${v}">${l}<span class="n">${n || ''}</span></button>`).join('')}</div><div class="says">${(tabBody[rd.tab] || tabBody.text)()}</div>`;
  } else body = `${m.kind === 'image' ? `<figure class="fig">${priceChart()}<figcaption>A sketch in place of the picture</figcaption></figure>` : ''}${pagesHTML(m, p.seg)}${m.pages && m.fragments.length ? `<p class="t-meta mock">The mockup holds only a few passages of this material. The app shows every page.</p>` : ''}`;
  return `<div class="view mt${side ? '' : ' solo'}" data-k="rd-${m.id}"><div class="pg" data-scroll data-doc><article class="doc" style="--z:${rd.zoom / 100}">${head}${busy}${body}</article></div>${side}</div>`;
}
/* the same text in a narrow column beside a chat: opens from a citation */
function readerAside(r) {
  const m = matById(r.id); if (!m) return '';
  return `<div class="insp rda" data-k="rda-${m.id}"><div class="rda-h"><span class="t"><b>${esc(m.title)}</b><small>${KIND[m.kind][1]}${r.seg ? ` · ${placeOf(m, r.seg)}` : ''}</small></span><button class="ib sm" data-go="materials?m=${m.id}${r.seg ? `&seg=${r.seg}` : ''}" title="Open in the reader" aria-label="Open in the reader">${ic('maximize-2')}</button><button class="ib sm" data-act="rda-close" aria-label="Close" title="Close">${ic('x')}</button></div><div class="insp-in"><div class="doc small">${m.fragments.length ? pagesHTML(m, r.seg) : '<p class="t-meta">No text yet.</p>'}</div></div></div>`;
}
ACT['rda-close'] = () => { UI.reader = null; draw(); };
ACT['m-ok'] = (el) => { matById(el.dataset.id).status = 'ready'; call('POST', `/kb/notifications/ocr-${el.dataset.id}/resolve`, { action: 'accept_all' }); toast('Marked as checked', 'ok'); draw(); };
ACT['rd-info'] = () => { rd.info = !rd.info; draw(); };
ACT['rd-zoom'] = (el) => { rd.zoom = clamp(rd.zoom + +el.dataset.v, 80, 150); draw(); };
ACT['rd-tab'] = (el) => { rd.tab = el.dataset.v; draw(); };
ACT['rd-to'] = (el) => { rd.tab = 'text'; draw(); after(() => { const t = $(`#sheet [data-seg="${el.dataset.seg}"]`); t?.scrollIntoView({ block: 'center', behavior: calm() ? 'auto' : 'smooth' }); t?.animate([{ backgroundColor: 'var(--accent-soft)' }, { backgroundColor: 'transparent' }], 1400); }); };
ACT['rd-find'] = () => { rd.find = rd.find === null ? '' : null; CSS.highlights?.clear(); draw(); after(() => $('[data-in="rdfind"]')?.focus()); };
INPUT.rdfind = (v) => { rd.find = v; if (!CSS.highlights) return; CSS.highlights.clear(); const q = v.trim().toLowerCase(), rs = []; if (!q) return; const w = document.createTreeWalker($('#sheet .doc'), NodeFilter.SHOW_TEXT); for (let n = w.nextNode(); n; n = w.nextNode()) for (let i = n.nodeValue.toLowerCase().indexOf(q); i >= 0; i = n.nodeValue.toLowerCase().indexOf(q, i + q.length)) { const r = new Range(); r.setStart(n, i); r.setEnd(n, i + q.length); rs.push(r); } CSS.highlights.set('find', new Highlight(...rs)); rs[0]?.startContainer.parentElement.scrollIntoView({ block: 'center' }); };
let clock = 0;
function playing(on) { rd.play = on; clearInterval(clock); if (on) clock = setInterval(() => { const m = matById(route.p.m); if (!m || route.s !== 'materials') { playing(false); return; } rd.t = Math.min(m.duration, rd.t + .5 * rd.speed); if (rd.t >= m.duration) playing(false); draw(); }, 500); draw(); }
ACT['rd-play'] = () => playing(!rd.play);
ACT['rd-speed'] = () => { rd.speed = { 1: 1.25, 1.25: 1.5, 1.5: 2, 2: 1 }[rd.speed]; draw(); };
ACT.seek = (el) => { if (route.s !== 'materials' || !route.p.m) { const id = UI.reader?.id; if (id) go('materials', { m: id }); after(() => { rd.t = +el.dataset.t; draw(); }); return; } rd.t = +el.dataset.t; draw(); };
ACT.scrub = (el, e) => { const r = el.getBoundingClientRect(); rd.t = clamp((e.clientX - r.left) / r.width, 0, 1) * matById(route.p.m).duration; draw(); };
ACT.moment = () => { const m = matById(route.p.m), f = lineAt(m); (m.moments ??= []).push({ id: uid('mo'), t: rd.t, text: f ? clip(f.text, 90) : 'Moment' }); m.moments.sort((a, b) => a.t - b.t); call('POST', `/kb/materials/${m.id}/annotations`, { start: rd.t }); toast(`Moment kept at ${mmss(rd.t)}`, 'ok'); };
ACT['moment-del'] = (el) => { const m = matById(route.p.m); m.moments = m.moments.filter((x) => x.id !== el.dataset.id); draw(); };
/* a selection inside the text opens Highlight / Note / Ask / Copy */
document.addEventListener('pointerup', (e) => {
  if (route.s !== 'materials' || !route.p.m || e.target.closest('.pop')) return;
  setTimeout(() => {
    const s = getSelection(), text = s.toString().trim(), box = s.rangeCount && s.anchorNode?.parentElement?.closest('.doc .frag');
    if (!text || !box || !box.contains(s.focusNode)) return;
    const seg = Number(box.closest('[data-seg]').dataset.seg), id = route.p.m;
    openPop(s.getRangeAt(0).getBoundingClientRect(), () => `<div class="selbar">${[['highlighter', 'Highlight', 'sel-mark'], ['sticky-note', 'Note', 'sel-note'], ['sparkles', 'Ask', 'sel-ask'], ['copy', 'Copy', 'sel-copy']].map(([i, l, a]) => `<button class="btn ghost sm" data-act="${a}">${ic(i)}${l}</button>`).join('')}</div>`, { key: 'sel', side: 'top', cls: 'bare', label: 'Selection', role: 'toolbar', sel: { id, seg, text } });
  });
});
const addMark = (note) => { const { id, seg, text } = UI.pop.sel, m = matById(id), k = { id: uid('mk'), seg, text, note }; (m.marks ??= []).push(k); call('POST', `/kb/materials/${id}/annotations`, { segment: seg, quote: text }); getSelection().removeAllRanges(); return k; };
ACT['sel-mark'] = () => { addMark(''); closePop(); };
ACT['sel-note'] = () => { const k = addMark(''); UI.pop = null; editNote(k); };
ACT['sel-ask'] = () => { const { id, text } = UI.pop.sel; askAbout(docRef(id), `«${clip(text, 160)}»: `); };
ACT['sel-copy'] = () => { navigator.clipboard?.writeText(UI.pop.sel.text).then(() => toast('Copied', 'ok'), () => toast('The browser did not allow copying', 'error')); closePop(); };
function editNote(k) { let v = k.note; INPUT.mnote = (x) => { v = x; }; ACT['mnote-save'] = () => { k.note = v.trim(); closeDialog(); }; openDialog('Note', () => `<h3>Note</h3><blockquote>${esc(clip(k.text, 160))}</blockquote><form data-act="mnote-save"><textarea class="area" data-in="mnote" data-focus rows="3" placeholder="What do you want to remember?">${esc(k.note)}</textarea><div class="dlg-foot"><span class="sp"></span><button type="button" class="btn ghost" data-act="dlg-close">Cancel</button><button class="btn fill">Save</button></div></form>`, { cls: 'small' }); }
ACT.mark = (el) => { const m = matById(route.p.m || UI.reader?.id), k = m.marks.find((x) => x.id === el.dataset.id); ACT['mark-note'] = () => { UI.pop = null; editNote(k); }; ACT['mark-del'] = () => { m.marks = m.marks.filter((x) => x !== k); closePop(); }; openPop(el, () => (k.note ? `<p class="pop-n">${esc(k.note)}</p>${sepLine}` : '') + mi('sticky-note', k.note ? 'Edit note' : 'Add a note', 'mark-note') + miBad('trash-2', 'Remove highlight', 'mark-del'), { key: k.id, label: 'Highlight' }); };
document.addEventListener('scroll', (e) => {
  const s = e.target; if (!s.dataset || !('scroll' in s.dataset)) return;
  if ('doc' in s.dataset) $('#tb').classList.toggle('past', s.scrollTop > 84);
  const n = $('#pgn'), m = n && matById(route.p.m);
  if (m) { const top = s.getBoundingClientRect().top + 120, at = $$('.pgbreak', s).filter((x) => x.getBoundingClientRect().top < top).at(-1); n.textContent = `p. ${at?.dataset.page ?? m.fragments[0].page} / ${m.pages}`; }
}, true);

const curFolderTitle = (p) => (p.st ? STATUSES.find((s) => s[0] === p.st)[2] : p.f ? folderName(p.f) : '');
PAGES.materials = {
  enter: (p) => { rd.find = null; CSS.highlights?.clear(); if (p.f && FOLDERS.some((f) => f.id === p.f)) openFolder = p.f; if (p.m && rd.id !== p.m) { playing(false); const m = matById(p.m); Object.assign(rd, { id: p.m, tab: 'text', t: segOf(m || { fragments: [] }, p.seg)?.start ?? 0 }); if (m && !m.read && m.status === 'ready') m.read = 1; } else if (!p.m) playing(false); },
  top: (p) => { const m = matById(p.m); if (m) return readerTop(m); const rows = MATERIALS.filter((x) => (!p.f || x.folder_id === p.f) && (!p.st || x.status === p.st)), ready = rows.filter((x) => x.status === 'ready').length;
    return crumb('materials', [curFolderTitle(p) && { t: curFolderTitle(p) }]) + tmeta([`<b>${rows.length}</b> ${rows.length === 1 ? 'material' : 'materials'}`, !p.st && rows.length && `<b>${ready}</b> ready`]) + `<span class="sp"></span><button class="btn line sm" data-act="intake">${ic('plus')}Add material</button>`; },
  mid: (p) => { const m = matById(p.m); return m ? readerMid(m) : materialsMid(p); },
  view: (p) => { const m = matById(p.m); return m ? readerView(m, p) : materialsView(p); },
  after: (p, fresh) => { if (fresh || !p.m) $('#tb').classList.remove('past'); if (fresh && p.seg) $(`#sheet [data-seg="${p.seg}"]`)?.scrollIntoView({ block: 'center' }); },
  key: (e) => {
    if (typing()) return;
    if (route.p.m) { const m = matById(route.p.m); if (media(m)) { if (e.key === ' ') { e.preventDefault(); playing(!rd.play); } if (e.key.toLowerCase() === 'm') ACT.moment(); if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') { rd.t = clamp(rd.t + (e.key === 'ArrowRight' ? 10 : -10), 0, m.duration); draw(); } } if (e.key === 'Escape') go('materials', { f: m.folder_id }); return; }
    const rows = materialRows(route.p), i = rows.indexOf(curMaterial(rows)), d = { ArrowDown: 1, ArrowUp: -1 }[e.key];
    if (d && rows.length) { e.preventDefault(); mt.cur = rows[clamp(i + d, 0, rows.length - 1)].id; UI.sel.clear(); draw(); after(() => $('#sheet [aria-selected=true]')?.scrollIntoView({ block: 'nearest' })); }
    if (e.key === 'Enter' && rows[i] && !document.activeElement?.closest('button')) go('materials', { m: rows[i].id });
    if ((e.key === 'Backspace' || e.key === 'Delete') && rows[i]) deleteMaterials(UI.sel.size > 1 ? [...UI.sel] : [rows[i].id]);
  },
};

/* ---------------------------------------------------------------- wiki */
const wk = { q: '', hist: false };
pageById('leakage').facts = [['Measured as', 'Rise abroad as a share of the cut at home', 'leak:2'], ['In models', '5–20%', 'leak:6'], ['In trade data', 'Close to zero', 'leak:6'], ['Limited by', 'Free allowances or a border adjustment', 'lecture:11']];
pageById('msr-p').facts = [['Takes in above', '833 million allowances', 'msr:2'], ['Gives back below', '400 million', 'msr:2'], ['Cancels since', '2023', 'msr:3']];
const wikiKinds = [['', 'All pages'], ['topics', 'Topics'], ['concept', 'Concepts'], ['note', 'Notes'], ['analysis', 'Analyses'], ['overview', 'Folder overviews']];
const byDate = (a, b) => b.updated_at - a.updated_at;
const wikiRows = (k) => WIKI.filter((p) => (!k || p.kind === k) && (!wk.q.trim() || (p.title + p.summary).toLowerCase().includes(wk.q.trim().toLowerCase()))).sort(byDate);
const backlinks = (p) => [...new Set([...p.links, ...WIKI.filter((x) => x.links.includes(p.id)).map((x) => x.id)])].map(pageById).filter((x) => x && x !== p);
function wikiMid(p) {
  const pg = pageById(p.p);
  if (pg) {
    const secs = [...new Set(pg.blocks.map((b) => b.section).filter(Boolean))], near = backlinks(pg);
    return `<div class="mid-h"><button class="ib sm" data-go="wiki${pg.kind !== 'concept' ? `?k=${pg.kind}` : ''}" aria-label="Back to the wiki">${ic('arrow-left')}</button><span class="t">${PKIND[pg.kind][2]}</span></div>`
      + (secs.length ? lbl('On this page') + list(secs.map((s, i) => row({ icon: 'align-left', text: s, act: 'wk-to', data: `data-i="${i}"` })).join('')) : '')
      + (near.length ? lbl('Linked pages', `<span class="n">${near.length}</span>`) + list(near.map((x) => row({ icon: PKIND[x.kind][0], text: x.title, to: `wiki?p=${x.id}` })).join('')) : '');
  }
  const group = (k, l, n) => { const r = wikiRows(k); return r.length ? lbl(l) + list(r.slice(0, n).map((x) => row({ icon: PKIND[k][0], text: x.title, right: ago(x.updated_at), to: `wiki?p=${x.id}` })).join('')) : ''; };
  return `<label class="sfield">${ic('search')}<input data-in="wq" value="${esc(wk.q)}" placeholder="Search wiki" aria-label="Search wiki"></label>` + list(row({ icon: 'table', text: 'All pages', right: WIKI.length, to: 'wiki', cur: !p.k }))
    + group('concept', 'Concepts', wk.q ? 12 : 6) + group('note', 'Notes', 5) + group('analysis', 'Analyses', 5);
}
INPUT.wq = (v) => { wk.q = v; draw(); };
function wikiIndex(p) {
  const k = p.k === 'topics' ? '' : p.k, rows = wikiRows(k);
  const tabs = `<div class="tabs" role="tablist" aria-label="Kinds">${wikiKinds.map(([id, l]) => `<button role="tab" data-go="wiki${id ? `?k=${id}` : ''}" aria-selected="${(p.k || '') === id}">${l}${id === 'topics' ? '' : `<span class="n">${id ? WIKI.filter((x) => x.kind === id).length : WIKI.length}</span>`}</button>`).join('')}</div>`;
  const body = p.k === 'topics' ? TOPICS.map((t) => { const r = rows.filter((x) => x.topic === t.id); return r.length ? `<section class="topic"><div class="sec">${t.title}<span class="note">${plural(r.length, 'page', 'pages')}</span></div><p class="topic-t">${t.text}</p><div class="chips">${r.map((x) => `<button class="chip" data-go="wiki?p=${x.id}">${esc(x.title)}</button>`).join('')}</div></section>` : ''; }).join('')
    : rows.length ? `<div class="hl-list"><span class="hl off" data-keep></span><table class="tbl"><thead><tr><th>Page</th><th>Kind</th><th class="num">Sources</th><th class="num">Links</th><th>Updated</th><th>By</th></tr></thead><tbody>${rows.map((x) => `<tr data-k="w-${x.id}" data-go="wiki?p=${x.id}"><td><div class="cell">${ic(PKIND[x.kind][0])}<span class="tx"><span class="tl"><b>${esc(x.title)}</b>${x.fix ? '<em class="wk-pend">change suggested</em>' : ''}</span><small>${esc(x.summary)}</small></span></div></td><td class="t-meta">${PKIND[x.kind][1]}</td><td class="num">${srcCount(x)}</td><td class="num">${backlinks(x).length}</td><td class="t-meta">${ago(x.updated_at)}</td><td class="t-meta">${x.by === 'user' ? 'You' : 'Agent'}</td></tr>`).join('')}</tbody></table></div>`
    : empty(3, 'No pages match', 'Try another word, or another kind of page.', '<button class="btn line" data-act="wk-clear">Clear search</button>');
  return `<div class="view pg" data-scroll data-k="wiki"><div class="pg-in">${tabs}${body}</div></div>`;
}
ACT['wk-clear'] = () => { wk.q = ''; go('wiki'); draw(); };
const cites = (list, order) => list.map((c) => { if (!order.includes(c.material_id)) order.push(c.material_id); return citeBtn(order.indexOf(c.material_id) + 1, c.material_id, c.seg); }).join('');
function wikiPage(p) {
  const order = [], secs = []; for (const b of p.blocks.slice(1)) { if (!secs.length || secs.at(-1)[0] !== b.section) secs.push([b.section, []]); secs.at(-1)[1].push(b); }
  const note = p.note, dis = (p.disputed || []).map((id) => p.blocks.find((b) => b.id === id)).filter(Boolean);
  const facts = p.facts ? `<dl class="facts">${p.facts.map(([k, v, c]) => `<dt>${k}</dt><dd>${v}${cites([{ material_id: c.split(':')[0], seg: +c.split(':')[1] }], order)}</dd>`).join('')}</dl>` : '';
  const body = secs.map(([s, bs], i) => `<section id="wk-${i}">${s ? `<h2>${esc(s)}</h2>` : ''}${bs.map((b) => `<p data-k="${b.id}"${p.disputed?.includes(b.id) ? ' class="disp"' : ''}>${esc(b.text)}${cites(b.citations, order)}${p.fix?.block_id === b.id ? '' : ''}</p>${p.fix?.block_id === b.id ? `<div class="fix" role="note"><div class="lbl">A correction is ready for this sentence</div><p class="fix-new">${esc(p.fix.replacement)}</p><p class="t-meta">${esc(p.fix.reason)}</p><div class="acts"><button class="btn fill sm" data-act="fix-use">Use this sentence</button><button class="btn ghost sm" data-act="fix-keep">Keep mine</button>${p.fix.chat ? `<button class="btn ghost sm" data-go="chats?c=${p.fix.chat}">From a chat</button>` : ''}</div></div>` : ''}`).join('')}</section>`).join('');
  return `<div class="view pg" data-scroll data-doc data-k="wp-${p.id}"><article class="doc wiki"><header class="doc-h"><h1>${esc(p.title)}</h1><p class="lead">${esc(p.summary)}</p></header>${facts}${body}
    ${dis.length > 1 ? `<section class="agree"><div class="sec flat">Do the sources agree?</div><div class="agree-g">${dis.map((b) => `<div><p>${esc(b.text)}</p><small>${b.citations.map((c) => `${esc(matById(c.material_id)?.title || 'Removed source')} · ${placeOf(matById(c.material_id) || { fragments: [] }, c.seg)}`).join('<br>')}</small></div>`).join('')}</div><div class="acts"><button class="btn line sm" data-act="wk-both">Keep both</button><button class="btn ghost sm" data-act="wk-ask-dis">${ic('sparkles')}Ask why they differ</button></div></section>` : ''}
    ${note !== undefined || p.noteEdit ? `<section class="mynote"><div class="sec flat">My note<span class="note">Only you write here</span></div>${p.noteEdit ? `<form data-act="note-save"><textarea class="area" data-in="wnote" rows="3" placeholder="Your words, next to the agent’s">${esc(note || '')}</textarea><div class="acts"><button class="btn fill sm">Save</button><button type="button" class="btn ghost sm" data-act="note-cancel">Cancel</button></div></form>` : `<p>${esc(note)}</p>`}</section>` : ''}
    ${order.length ? `<div class="sec flat">Sources</div>${list(order.map((id, i) => { const m = matById(id); return m ? row({ icon: `<span class="cite still">${i + 1}</span>`, text: m.title, right: `${esc(m.by)}${m.year ? ` · ${m.year}` : ''}`, act: 'src-open', data: `data-id="${id}"` }) : ''; }).join(''), 'flush')}` : ''}
    ${(p.chats || []).map(chatById).filter(Boolean).length ? `<div class="sec flat">From chats</div>${list(p.chats.map(chatById).filter(Boolean).map((c) => row({ icon: 'message-circle', text: c.title, right: chatWhen(c), to: `chats?c=${c.id}` })).join(''), 'flush')}` : ''}</article></div>`;
}
const curPage = () => pageById(route.p.p);
ACT['wk-to'] = (el) => $(`#wk-${el.dataset.i}`)?.scrollIntoView({ behavior: calm() ? 'auto' : 'smooth', block: 'start' });
ACT['fix-use'] = () => { const p = curPage(), b = p.blocks.find((x) => x.id === p.fix.block_id), was = b.text, fix = p.fix; b.text = fix.replacement; p.fix = null; p.updated_at = NOW; call('POST', `/kb/corrections/${fix.id}/accept`); toast('Sentence replaced. The old one is in History.', 'ok', ['Undo', () => { b.text = was; p.fix = fix; draw(); }]); };
ACT['fix-keep'] = () => { const p = curPage(), fix = p.fix; p.fix = null; call('POST', `/kb/corrections/${fix.id}/keep`); toast('Your sentence stays', 'info', ['Undo', () => { p.fix = fix; draw(); }]); };
ACT['wk-both'] = () => { const p = curPage(), was = p.disputed; p.disputed = null; const n = NOTICES.find((x) => x.page === p.id && x.kind === 'discrepancy'); if (n) n.done = true; toast('Both stay on the page', 'ok', ['Undo', () => { p.disputed = was; if (n) n.done = false; draw(); }]); };
ACT['wk-ask-dis'] = () => askAbout(refOf('page', curPage().id), `Why do the sources on «${curPage().title}» give different numbers?`);
ACT['wk-ask'] = () => askAbout(refOf('page', curPage().id));
INPUT.wnote = (v) => { wk.note = v; };
ACT['wk-note'] = () => { const p = curPage(); UI.pop = null; p.noteEdit = true; wk.note = p.note || ''; draw(); after(() => { const t = $('[data-in="wnote"]'); t?.scrollIntoView({ block: 'center' }); t?.focus(); }); };
ACT['note-save'] = () => { const p = curPage(); p.noteEdit = false; p.note = wk.note.trim() || undefined; call('PUT', '/kb/wiki/paper/note', { page_id: p.id, body: p.note }); draw(); };
ACT['note-cancel'] = () => { curPage().noteEdit = false; draw(); };
ACT['wk-more'] = (el) => { const p = curPage(); openPop(el, () => mi('graph', 'Connections', 'wk-graph') + mi('history', 'History', 'wk-hist') + mi('layers', 'Make cards', 'wk-cards') + mi('pencil', p.by === 'user' ? 'Edit' : p.note ? 'Edit my note' : 'Add my note', p.by === 'user' ? 'wk-edit' : 'wk-note') + sepLine + miBad('trash-2', 'Delete page…', 'wk-del'), { key: 'wk', align: 'end', label: 'Page' }); };
ACT['wk-graph'] = () => { const id = route.p.p; UI.pop = null; go('graph', { n: id }); };
ACT['wk-cards'] = () => openNewDeck([refOf('page', curPage().id)]);
ACT['wk-hist'] = () => { const p = curPage(); openDialog('History', () => `<h3>History</h3><p>${esc(p.title)}</p><ol class="hist">${[[ago(p.updated_at), p.by === 'user' ? 'You changed the text' : 'The agent rewrote a sentence', srcCount(p) + ' sources'], [ago(new Date(+p.updated_at - 6 * DAY_MS)), 'A source was added', ''], [ago(new Date(+p.updated_at - 20 * DAY_MS)), p.by === 'user' ? 'You created the page' : 'The agent created the page', '']].map(([d, t, n]) => `<li><time>${d}</time><span>${t}</span><small>${n}</small></li>`).join('')}</ol><div class="dlg-foot"><span class="sp"></span><button class="btn fill" data-act="dlg-close" data-focus>Done</button></div>`, { cls: 'small' }); };
ACT['wk-del'] = () => { const p = curPage(); confirmBox({ title: `Delete «${clip(p.title, 40)}»?`, text: `${plural(backlinks(p).length, 'page links', 'pages link')} here. Their text stays, the links go. The materials are not touched.`, action: 'Delete page', danger: true, run: () => { call('DELETE', `/kb/wiki/pages/${p.id}`); WIKI.splice(WIKI.indexOf(p), 1); go('wiki'); toast('Page deleted'); } }); };
function pageEditor(p) {
  const v = { title: p?.title || '', text: p ? p.blocks.slice(1).map((b) => b.text).join('\n\n') : '' }; UI.pop = null;
  INPUT['pg-t'] = (x) => { v.title = x; }; INPUT['pg-x'] = (x) => { v.text = x; };
  ACT['pg-save'] = () => {
    if (!v.title.trim()) { toast('A page needs a title.'); return; }
    const paras = v.text.split(/\n{2,}/).map((x) => x.trim()).filter(Boolean), id = p?.id || uid('pg');
    const next = { title: v.title.trim(), summary: p?.summary && paras.length ? p.summary : clip(paras[0] || 'An empty page.', 120), updated_at: NOW, blocks: [{ id: `${id}-0`, section: '', text: '', citations: [] }, ...paras.map((text, i) => ({ id: `${id}-${i + 1}`, section: p?.blocks[i + 1]?.section || '', text, citations: p?.blocks[i + 1]?.citations || [] }))] };
    if (p) Object.assign(p, next); else WIKI.unshift({ id, kind: 'note', by: 'user', links: [], ...next });
    if (p) call('PATCH', `/kb/wiki/pages/${id}`, { title: next.title }); else call('POST', '/kb/wiki/paper/note', { title: next.title }); closeDialog(); go('wiki', { p: id });
  };
  openDialog(p ? 'Edit page' : 'New page', () => `<form data-act="pg-save" class="pged"><input class="pged-t" data-in="pg-t" data-focus value="${esc(v.title)}" placeholder="Title" aria-label="Title" maxlength="200"><textarea class="pged-x" data-in="pg-x" rows="11" placeholder="Write in your own words. An empty line starts a new paragraph.">${esc(v.text)}</textarea><div class="dlg-foot"><span class="t-meta">Saved as a note. The agent never rewrites it.</span><span class="sp"></span><button type="button" class="btn ghost" data-act="dlg-close">Cancel</button><button class="btn fill">${p ? 'Save' : 'Create'}</button></div></form>`, { cls: 'wide' });
}
ACT['wk-new'] = () => pageEditor(null); ACT['wk-edit'] = () => pageEditor(curPage());
PAGES.wiki = {
  top: (p) => { const pg = pageById(p.p); if (pg) return crumb('wiki', [{ t: PKIND[pg.kind][2], to: `wiki?k=${pg.kind}` }, { t: pg.title, cls: 'late' }]) + tmeta([`<b>${srcCount(pg)}</b> ${srcCount(pg) === 1 ? 'source' : 'sources'}`, `updated ${ago(pg.updated_at).replace(/^(T|Y)/, (x) => x.toLowerCase())}`]) + `<span class="sp"></span><button class="btn line sm" data-act="wk-ask">${ic('sparkles')}Ask</button><button class="ib sm" data-act="wk-more" aria-label="More" title="More" aria-haspopup="menu">${ic('ellipsis')}</button>`;
    const c = WIKI.reduce((n, x) => n + x.blocks.reduce((k, b) => k + b.citations.length, 0), 0), d = WIKI.filter((x) => x.disputed).length; return crumb('wiki') + tmeta([`<b>${c}</b> citations`, d && `<b>${d}</b> disputed`]) + `<span class="sp"></span><button class="btn line sm" data-act="wk-new">${ic('plus')}New page</button>`; },
  mid: wikiMid, view: (p) => { const pg = pageById(p.p); return pg ? wikiPage(pg) : wikiIndex(p); },
  after: (p, fresh) => { if (fresh || !p.p) $('#tb').classList.remove('past'); },
  key: (e) => { if (e.key === 'Escape' && route.p.p && !typing()) go('wiki'); },
};

/* ---------------------------------------------------------------- graph */
const gr = { q: '', only: false, x: 0, y: 0, z: 1, key: '', nodes: [], edges: [], drag: null };
function graphReset() { gr.key = ''; }
const inFolder = (p, f) => p.blocks.some((b) => b.citations.some((c) => matById(c.material_id)?.folder_id === f));
function graphBuild() {
  const pages = WIKI.filter((p) => p.kind !== 'overview' && inFolder(p, openFolder) && (!gr.only || p.kind === 'concept')), at = new Map(pages.map((p, i) => [p.id, i]));
  const nodes = pages.map((p, i) => ({ id: p.id, name: p.title, note: p.kind !== 'concept', x: (rand(i + 1) - .5) * 620, y: (rand(i + 60) - .5) * 460, vx: 0, vy: 0, deg: 0 })), edges = [], seen = new Set();
  for (const p of pages) for (const l of p.links) { const k = [p.id, l].sort().join(); if (!at.has(l) || seen.has(k)) continue; seen.add(k); const e = [at.get(p.id), at.get(l)]; edges.push(e); nodes[e[0]].deg++; nodes[e[1]].deg++; }
  for (let it = 0; it < 320; it++) {
    for (let a = 0; a < nodes.length; a++) for (let b = a + 1; b < nodes.length; b++) { const dx = nodes[a].x - nodes[b].x, dy = nodes[a].y - nodes[b].y, f = 210 / (dx * dx + dy * dy + 40); nodes[a].vx += dx * f; nodes[a].vy += dy * f; nodes[b].vx -= dx * f; nodes[b].vy -= dy * f; }
    for (const [a, b] of edges) { const dx = nodes[b].x - nodes[a].x, dy = nodes[b].y - nodes[a].y; nodes[a].vx += dx * .012; nodes[a].vy += dy * .012; nodes[b].vx -= dx * .012; nodes[b].vy -= dy * .012; }
    for (const n of nodes) { n.vx -= n.x * .006; n.vy -= n.y * .008; n.x += n.vx; n.y += n.vy; n.vx *= .5; n.vy *= .5; }
  }
  Object.assign(gr, { nodes, edges });
}
const nr = (n) => 4 + Math.min(n.deg, 9) * 1.05;
function graphFit() { const s = $('#gsvg'); if (!s || !gr.nodes.length) return; const xs = gr.nodes.map((n) => n.x), ys = gr.nodes.map((n) => n.y), x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys), side = route.p.n ? 330 : 0, W = s.clientWidth - side, H = s.clientHeight;
  gr.z = clamp(Math.min((W - 220) / Math.max(1, x1 - x0), (H - 130) / Math.max(1, y1 - y0)), .4, 2); gr.x = W / 2 - ((x0 + x1) / 2) * gr.z; gr.y = H / 2 - ((y0 + y1) / 2) * gr.z; graphDraw(); }
function graphDraw() {
  const s = $('#gsvg'); if (!s) return; const cur = gr.nodes.findIndex((n) => n.id === (gr.over || route.p.n)), near = new Set([cur]), q = gr.q.trim().toLowerCase();
  if (cur >= 0) for (const [a, b] of gr.edges) { if (a === cur) near.add(b); if (b === cur) near.add(a); }
  const P = gr.nodes.map((n) => [n.x * gr.z + gr.x, n.y * gr.z + gr.y]), dim = (i) => (q ? !gr.nodes[i].name.toLowerCase().includes(q) : cur >= 0 && !near.has(i));
  const boxes = [], hit = (b) => boxes.some((o) => o[0] < b[2] && o[2] > b[0] && o[1] < b[3] && o[3] > b[1]) || gr.nodes.some((n, j) => P[j][0] + nr(n) > b[0] && P[j][0] - nr(n) < b[2] && P[j][1] + nr(n) > b[1] && P[j][1] - nr(n) < b[3]);
  const names = gr.nodes.map((n, i) => i).sort((a, b) => (b === cur) - (a === cur) || dim(a) - dim(b) || gr.nodes[b].deg - gr.nodes[a].deg).map((i) => {
    const n = gr.nodes[i], [x, y] = P[i], o = nr(n) + 5, w = n.name.length * 6.3, spots = [[x + o, y + 4, 'start', [x + o - 2, y - 8, x + o + w, y + 7]], [x - o, y + 4, 'end', [x - o - w, y - 8, x - o + 2, y + 7]], [x, y + o + 11, 'middle', [x - w / 2, y + o, x + w / 2, y + o + 14]], [x, y - o - 3, 'middle', [x - w / 2, y - o - 14, x + w / 2, y - o]]];
    const sp = spots.find((v) => !hit(v[3])); if (!sp && i !== cur) return ''; const v = sp || spots[0]; boxes.push(v[3]); return `<text x="${v[0].toFixed(1)}" y="${v[1].toFixed(1)}" text-anchor="${v[2]}"${dim(i) ? ' class="dim"' : ''}>${esc(n.name)}</text>`; }).join('');
  s.innerHTML = gr.edges.map(([a, b]) => `<line x1="${P[a][0]}" y1="${P[a][1]}" x2="${P[b][0]}" y2="${P[b][1]}"${cur >= 0 && (a === cur || b === cur) ? ' class="on"' : q || cur >= 0 ? ' class="dim"' : ''}/>`).join('')
    + gr.nodes.map((n, i) => `<circle data-n="${n.id}" class="${n.note ? 'm' : 'c'}${n.id === route.p.n ? ' on' : ''}${dim(i) ? ' dim' : ''}" cx="${P[i][0]}" cy="${P[i][1]}" r="${nr(n)}"/>`).join('') + names;
}
function graphMount() {
  const s = $('#gsvg'); if (!s) return; const key = [openFolder, gr.only, WIKI.length].join('|');
  if (gr.key !== key) { gr.key = key; graphBuild(); graphFit(); } else graphDraw();
  if (s._on) return; s._on = true;
  s.addEventListener('pointerdown', (e) => { const id = e.target.dataset?.n; gr.drag = { id, x: e.clientX, y: e.clientY, moved: false }; s.setPointerCapture(e.pointerId); });
  s.addEventListener('pointermove', (e) => {
    const d = gr.drag; if (!d) { const o = e.target.dataset?.n || ''; if (o !== (gr.over || '')) { gr.over = o; graphDraw(); } return; }
    const dx = e.clientX - d.x, dy = e.clientY - d.y; if (!d.moved && Math.hypot(dx, dy) < 4) return; d.moved = true; d.x = e.clientX; d.y = e.clientY;
    if (d.id) { const n = gr.nodes.find((x) => x.id === d.id); n.x += dx / gr.z; n.y += dy / gr.z; } else { gr.x += dx; gr.y += dy; } graphDraw();
  });
  s.addEventListener('pointerup', () => { const d = gr.drag; gr.drag = null; if (d && !d.moved) { gr.over = ''; patchRoute({ n: d.id || undefined }); } });
  s.addEventListener('dblclick', () => { if (route.p.n) go('wiki', { p: route.p.n }); });
  s.addEventListener('wheel', (e) => { e.preventDefault(); const r = s.getBoundingClientRect(); graphZoom(Math.exp(-e.deltaY * .0016), e.clientX - r.left, e.clientY - r.top); }, { passive: false });
  new ResizeObserver(() => graphFit()).observe(s);
}
function graphZoom(k, x, y) { const z = clamp(gr.z * k, .3, 4), f = z / gr.z; gr.x = x - (x - gr.x) * f; gr.y = y - (y - gr.y) * f; gr.z = z; graphDraw(); }
ACT['g-zoom'] = (el) => { const s = $('#gsvg'); graphZoom(+el.dataset.v, s.clientWidth / 2, s.clientHeight / 2); };
ACT['g-fit'] = () => graphFit(); ACT['g-only'] = (el) => { gr.only = el.dataset.v === 'concepts'; draw(); }; ACT['g-close'] = () => patchRoute({ n: undefined });
INPUT.gq = (v) => { gr.q = v; graphDraw(); };
function graphCard(p) {
  const near = backlinks(p).filter((x) => x.kind !== 'overview'), group = (t, r) => (r.length ? `<div class="lbl">${t}</div>${list(r.map((x) => row({ icon: `<span class="gdot${x.kind === 'concept' ? '' : ' m'}"></span>`, text: x.title, right: backlinks(x).length, to: `graph?n=${x.id}` })).join(''))}` : '');
  return `<aside class="insp float" aria-label="Selected page" data-k="gc-${p.id}"><div class="insp-in"><div class="lbl">${PKIND[p.kind][1]} · ${plural(near.length, 'link', 'links')}<span class="sp"></span><button class="ib" data-act="g-close" aria-label="Close" title="Close">${ic('x')}</button></div><h3>${esc(p.title)}</h3><p class="by">${esc(p.summary)}</p>
    ${group('Concepts', near.filter((x) => x.kind === 'concept'))}${group('Notes', near.filter((x) => x.kind !== 'concept'))}</div><div class="insp-foot"><button class="btn fill sm" data-go="wiki?p=${p.id}">Open page</button><button class="btn ghost sm" data-act="g-ask" data-id="${p.id}">${ic('sparkles')}Ask about this</button></div></aside>`;
}
ACT['g-ask'] = (el) => askAbout(refOf('page', el.dataset.id));
PAGES.graph = {
  enter: (p) => { const pg = pageById(p.n); if (pg && !inFolder(pg, openFolder)) { const f = FOLDERS.find((x) => inFolder(pg, x.id)); if (f) openFolder = f.id; } gr.over = ''; },
  top: () => { const n = WIKI.filter((p) => p.kind !== 'overview' && inFolder(p, openFolder)).length; return crumb('graph', [{ html: `<button class="pick" data-act="folder-pop" aria-label="Folder: ${esc(folderName(openFolder))}" aria-haspopup="menu">${ic('folder-open')}${esc(folderName(openFolder))}${ic('chevron-down')}</button>` }]) + tmeta([`<b>${n}</b> ${n === 1 ? 'page' : 'pages'}`]); },
  mid: (p) => { const r = WIKI.filter((x) => x.kind !== 'overview' && inFolder(x, openFolder)).sort((a, b) => backlinks(b).length - backlinks(a).length); return `<label class="sfield">${ic('search')}<input data-in="gq" value="${esc(gr.q)}" placeholder="Find a page" aria-label="Find a page"></label>` + lbl('Pages here', '<span class="n">links</span>') + (r.length ? list(r.map((x) => row({ icon: `<span class="gdot${x.kind === 'concept' ? '' : ' m'}"></span>`, text: x.title, right: backlinks(x).length, to: `graph?n=${x.id}`, cur: p.n === x.id })).join('')) : '<div class="foot">No page cites a material from this folder yet.</div>'); },
  view: (p) => { const pg = pageById(p.n), any = WIKI.some((x) => inFolder(x, openFolder)); return `<div class="view g54" data-k="graph">${any ? `<div class="g54-c"><svg id="gsvg" data-keep aria-label="Pages and their links"></svg><div class="g54-leg"><span><i></i>Concept</span><span><i class="m"></i>Note</span></div>
    <div class="g54-top">${seg([['all', 'All'], ['concepts', 'Concepts']], gr.only ? 'concepts' : 'all', 'g-only', 'Show')}</div><div class="g54-z"><button class="ib sm" data-act="g-zoom" data-v=".8" aria-label="Zoom out">${ic('minus')}</button><button class="ib sm" data-act="g-zoom" data-v="1.25" aria-label="Zoom in">${ic('plus')}</button><button class="ib sm" data-act="g-fit" aria-label="Fit">${ic('maximize-2')}</button></div></div>${pg ? graphCard(pg) : ''}` : empty(8, 'No pages yet', 'When a material from this folder is read, its concepts appear here with the links between them.')}</div>`; },
  after: () => graphMount(),
  key: (e) => { if (e.key === 'Escape' && route.p.n) ACT['g-close'](); if (e.key === 'Enter' && route.p.n && !typing()) go('wiki', { p: route.p.n }); },
};
