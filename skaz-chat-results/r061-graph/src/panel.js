/* What stands around the sheet: the sidebar's folders, the connections on the right, the search for new ones, the vaults. */
const tick = (on, half) => `<span class="tick" aria-hidden="true"${on ? ' data-on' : ''}${half ? ' data-half' : ''}>${on ? ic('check') : half ? ic('minus') : ''}</span>`;
const gCount = (f) => [...GP.values()].filter((p) => p.fs.includes(f)).length;
/* ---------------------------------------------------------------- sidebar: one click looks inside, ticks compare */
function foldRow(f, sc, own) {
  const on = own ? sc.mine.includes(f.id) : sc.theirs.includes(f.id), cur = sc.on.length === 1 && on && own;
  return `<div class="fr${cur ? ' cur' : ''}"><button class="tk" role="checkbox" aria-checked="${on}" aria-label="Compare ${esc(f.name)}" title="Tick to compare" data-act="g-tick" data-v="${f.id}">${tick(on)}</button><button class="row" data-act="${own ? 'g-only-f' : 'g-tick'}" data-v="${f.id}"${cur ? ' aria-current="true"' : ''}><span class="t">${esc(f.name)}</span><span class="n">${gCount(f.id)}</span></button></div>`;
}
function graphMid(p) {
  const sc = gScope(p), q = gs.q.trim().toLowerCase(), me = vaultOf(gs.active), find = `<label class="sfield">${ic('search')}<input data-in="gq" value="${esc(gs.q)}" placeholder="Find a page" aria-label="Find a page"></label>`;
  if (q) { const r = gPages(sc).filter((x) => x.t.toLowerCase().includes(q)).sort((a, b) => b.deg - a.deg); return find + lbl('Pages', `<span class="n">${r.length}</span>`) + (r.length ? list(r.slice(0, 40).map((x) => row({ icon: `<span class="gdot${x.note ? ' m' : x.shared ? ' s' : ''}"></span>`, text: x.t, right: `<span class="n fo">${esc(GF.get(x.f).name)}</span>`, act: 'g-page', data: `data-v="${esc(x.key)}"`, cur: p.n === x.key })).join('')) : `<div class="foot">No page in ${esc(sc.title)} matches.</div>`); }
  const others = GV.filter((v) => v !== me);
  return find + list(row({ icon: 'library', text: me.name, right: gPages(gScope({})).length, act: 'g-all', cur: !sc.on.length }) + me.folders.map((f) => foldRow(f, sc, true)).join('')
    + others.map((v) => { const n = v.folders.filter((f) => sc.theirs.includes(f.id)).length, open = n > 0 || gs.unfold.has(v.id);
      return `<div class="fr v"><button class="tk" role="checkbox" aria-checked="${n === v.folders.length ? 'true' : n ? 'mixed' : 'false'}" aria-label="Compare with ${esc(v.name)}" title="Tick to compare with this vault" data-act="g-tick-v" data-v="${v.id}">${tick(n === v.folders.length, n > 0)}</button><button class="row" data-act="g-unfold" data-v="${v.id}" aria-expanded="${open}"><span class="t">${esc(v.name)}</span><span class="n">read only</span>${ic('chevron-down', 'chev')}</button></div>${open ? `<div class="sub">${v.folders.map((f) => foldRow(f, sc, false)).join('')}</div>` : ''}`; }).join(''), 'gfl');
}
const setIn = (ids) => gGo({ in: ids.join(',') || undefined, l: undefined, n: undefined });
ACT['g-all'] = () => setIn([]);
ACT['g-only-f'] = (el) => setIn([el.dataset.v]);
ACT['g-tick'] = (el) => { const { on } = gScope(route.p), v = el.dataset.v; setIn(on.includes(v) ? on.filter((x) => x !== v) : [...on, v]); };
ACT['g-tick-v'] = (el) => { const { on, theirs } = gScope(route.p), own = vaultOf(el.dataset.v).folders.map((f) => f.id), all = own.every((f) => theirs.includes(f)); setIn([...on.filter((x) => !own.includes(x)), ...(all ? [] : own)]); };
ACT['g-unfold'] = (el) => { const v = el.dataset.v; if (gs.unfold.has(v)) gs.unfold.delete(v); else gs.unfold.add(v); draw(); };
ACT['g-page'] = (el) => { const pg = GP.get(el.dataset.v); gs.panel = true; gs.moved = true; gGo({ n: pg.key, l: undefined }, true); after(() => lookAt([pg, ...sc0.text.filter((e) => e.includes(pg)).flat()], 1)); };
INPUT.gq = (v) => { gs.q = v; draw(); };

/* ---------------------------------------------------------------- the connections on the right */
const place = (pg, sc) => (sc.mode === 'folder' ? pg.srcT : sc.mode === 'vaults' && pg.v !== gs.active ? `${GF.get(pg.f).name}, ${vaultOf(pg.v).name}` : GF.get(pg.f).name);
function linkCard(l, sc, open) {
  const side = (pg, q) => `<figure><figcaption><b>${esc(pg.t)}</b><button class="lnk" data-act="g-src" data-v="${esc(q[1])}">${esc(q[1])} · ${esc(q[2])}</button></figcaption><blockquote>${esc(q[0])}</blockquote></figure>`;
  return `<article class="lk${open ? ' open' : ''}" data-k="${l.id}"><button class="lk-h" data-act="g-link" data-v="${l.id}" aria-expanded="${open}"><span class="lk-t${l.st === 'new' ? ' nw' : ''}"><span><b>${esc(l.A.t)}</b><small>${esc(place(l.A, sc))}</small></span><span><b>${esc(l.B.t)}</b><small>${esc(place(l.B, sc))}</small></span></span><span class="why">${esc(l.why)}</span></button>
    ${open ? `<div class="lk-b">${side(l.A, l.q[0])}${side(l.B, l.q[1])}<div class="lk-f">${l.st === 'new' ? `<button class="btn fill sm" data-act="g-keep" data-v="${l.id}">Keep</button><button class="btn ghost sm" data-act="g-drop" data-v="${l.id}">Dismiss</button>` : `<span class="t-meta">${l.A.v === l.B.v ? 'In the Wiki, on both pages' : 'Kept in SKAZ, not in the files'}</span><span class="sp"></span><button class="btn ghost sm" data-act="g-drop" data-v="${l.id}">Remove</button>`}</div></div>` : ''}</article>`;
}
function linksPanel(p, sc) {
  const all = gLinks(sc).filter(pairHas), n = (t) => all.filter((l) => l.st === t).length, cur = gLink(p.l), tab = cur && linkIn(sc, cur) ? cur.st : gs.tab, rows = all.filter((l) => l.st === tab), pair = gs.pair && sc0.isl.filter((s) => gs.pair.split('|').includes(s.id)), f = gs.find?.key === sc.key ? gs.find : null;
  const canPair = pair?.length === 2 && sc.mode === 'folders' && sc.folders.length > 2;
  return `<div class="insp-in" data-scroll><div class="lbl">Connections<span class="sp"></span><button class="ib" data-act="g-panel" aria-label="Hide connections" title="Hide connections">${ic('panel-right-close')}</button></div>
    ${pair?.length === 2 ? `<div class="pairc"><span>${esc(pair[0].name)} and ${esc(pair[1].name)}</span>${canPair ? `<button class="btn line sm" data-act="g-pair-only">Only these two</button>` : ''}<button class="ib sm" data-act="g-pair-off" aria-label="Show all" title="Show all">${ic('x')}</button></div>` : ''}
    <div class="lk-top">${seg([['new', `New ${n('new')}`], ['kept', `Kept ${n('kept')}`]], tab, 'g-tab', 'Connections')}<span class="t-meta">Least obvious first</span></div>
    ${f?.state === 'running' ? `<div class="fnd"><div>${spin()}<span>Reading pair ${Math.min(f.done + 1, f.total)} of ${f.total}</span><span class="sp"></span><button class="btn ghost sm" data-act="g-stop">Stop</button></div>${meter(f.done / f.total * 100)}</div>` : ''}
    ${f?.state === 'done' ? `<div class="fnd done">${ic('check')}<span>${f.found ? `${plural(f.found, 'new connection', 'new connections')}. ` : ''}${plural(f.done - f.found, 'pair', 'pairs')} had nothing to quote from both sides.</span></div>` : ''}
    <div class="lks">${rows.map((l) => linkCard(l, sc, p.l === l.id)).join('')}</div>
    ${rows.length ? '' : `<div class="nol"><b>${tab === 'new' ? 'Nothing waits for you' : 'Nothing kept yet'}</b><p>${tab === 'new' ? `“Find connections” compares the pages of ${esc(pair?.length === 2 ? 'these two' : sc.title)} by meaning and shows only what can be quoted from both sides.` : 'A connection you keep is written to both pages with its quotes.'}</p></div>`}</div>`;
}
function pagePanel(p, sc) {
  const pg = GP.get(p.n), ls = gLinks(sc).filter((l) => l.A === pg || l.B === pg), near = [...new Set(GTEXT.filter((e) => e.includes(pg)).map(([a, b]) => (a === pg ? b : a)))].filter((x) => inScope(sc, x)).sort((a, b) => b.deg - a.deg);
  return `<div class="insp-in" data-scroll><div class="lbl"><button class="ib" data-act="g-back" aria-label="Back to connections" title="Back to connections">${ic('arrow-left')}</button>${pg.note ? 'Note' : 'Concept'}<span class="sp"></span><button class="ib" data-act="g-panel" aria-label="Hide" title="Hide">${ic('panel-right-close')}</button></div>
    <h3>${esc(pg.t)}</h3><p class="by">${pg.shared ? `In ${pg.fs.map((f) => esc(GF.get(f).name)).join(' and ')}` : `${esc(GF.get(pg.f).name)} · ${esc(pg.srcT)}`}</p>
    ${ls.length ? `<div class="lbl">Connections<span class="sp"></span><span class="n">${ls.length}</span></div><div class="lks">${ls.map((l) => linkCard(l, sc, false)).join('')}</div>` : ''}
    ${near.length ? `<div class="lbl">Linked in the text<span class="sp"></span><span class="n">${near.length}</span></div>${list(near.map((x) => row({ icon: `<span class="gdot${x.note ? ' m' : x.shared ? ' s' : ''}"></span>`, text: x.t, right: x.f !== pg.f ? `<span class="n fo">${esc(GF.get(x.f).name)}</span>` : '', act: 'g-page', data: `data-v="${esc(x.key)}"` })).join(''))}` : ''}</div>
    <div class="insp-foot"><button class="btn fill sm" data-act="g-open">Open page</button><button class="btn ghost sm" data-act="g-ask61">${ic('sparkles')}Ask about this</button></div>`;
}
ACT['g-panel'] = () => { gs.panel = !gs.panel; draw(); };
ACT['g-back'] = () => gGo({ n: undefined }, true);
ACT['g-tab'] = (el) => { gs.tab = el.dataset.v; if (route.p.l) gGo({ l: undefined }, true); else draw(); };
ACT['g-link'] = (el) => { const l = gLink(el.dataset.v); if (route.p.l === l.id) { gGo({ l: undefined }, true); return; } gs.tab = l.st; gGo({ l: l.id, n: undefined }, true); after(() => showLink(l)); };
ACT['g-pair-off'] = () => { gs.pair = null; gs.moved = false; fly(fitAll()); draw(); };
ACT['g-pair-only'] = () => setIn(sc0.isl.filter((s) => gs.pair.split('|').includes(s.id)).map((s) => s.folder));
ACT['g-src'] = (el) => toast(`In the app this opens «${el.dataset.v}» at the quoted place`);
ACT['g-open'] = () => toast(`In the app this opens «${GP.get(route.p.n).t}» in the Wiki`);
ACT['g-ask61'] = () => { const pg = GP.get(route.p.n); go('chats'); after(() => { const f = $('#cmp-field'); if (f) { f.focus(); f.value = `How is “${pg.t}” connected to the rest of ${vaultOf(gs.active).name}?`; f.dispatchEvent(new Event('input', { bubbles: true })); } }); };
const nextNew = (l) => { const sc = gScope(route.p), rest = gLinks(sc).filter(pairHas).filter((x) => x.st === 'new'), i = GLINKS.indexOf(l); return rest.find((x) => GLINKS.indexOf(x) > i) || rest[0]; };
ACT['g-keep'] = (el) => { const l = gLink(el.dataset.v), here = l.A.v === l.B.v; l.st = 'kept'; call('POST', `/kb/graph/connections/${l.id}/keep`); step(l, 'new', here ? `Kept. «${l.A.t}» and «${l.B.t}» now quote each other` : `Kept in SKAZ. The files of ${vaultOf(l.A.v === gs.active ? l.B.v : l.A.v).name} did not change`); };
ACT['g-drop'] = (el) => { const l = gLink(el.dataset.v), was = l.st; l.st = 'gone'; call('POST', `/kb/graph/connections/${l.id}/dismiss`); step(l, was, was === 'new' ? 'Dismissed. This pair will not be suggested again' : 'Removed from both pages'); };
/* after a decision the next new connection opens, so a list is answered without going back to it */
function step(l, was, text) { const next = was === 'new' ? nextNew(l) : null; gGo({ l: next?.id, n: undefined }, true); if (next) after(() => showLink(next)); toast(text, 'ok', ['Undo', () => { l.st = was; gs.tab = was; gGo({ l: l.id, n: undefined }, true); after(() => showLink(l)); }]); }

/* ---------------------------------------------------------------- the search for connections */
const pairsIn = (sc) => { const g = Object.values(Object.groupBy(gPages(sc).filter((p) => !p.shared), (p) => (sc.mode === 'folder' ? p.src : p.f))).map((x) => x.length); let n = 0; g.forEach((a, i) => g.slice(i + 1).forEach((b) => { n += a * b; })); return n; };
ACT['g-find'] = (el) => { const sc = gScope(route.p); openPop(el, () => `<div class="pop-h"><b>Find connections</b><small>${sc.mode === 'folder' ? `Between the materials of ${esc(sc.title)}` : `In ${esc(sc.title)}`}</small></div>
  <div class="pop-r"><span>Compare by meaning<small>On this Mac, free</small></span><span class="tnum">${plural(pairsIn(sc), 'pair', 'pairs')}</span></div>
  <div class="pop-r"><span>Check the closest<small>With your model, counts towards its limit</small></span>${seg([['12', '12'], ['24', '24'], ['48', '48']], String(gs.pairs), 'g-pairs', 'Pairs to check')}</div>
  <div class="pop-n">Only the passages behind these pages are sent. A connection is shown when the model can quote both sides.</div>
  <button class="btn fill wide" data-act="g-run">Check ${gs.pairs} pairs</button>`, { key: 'g-find', align: 'end', cls: 'w340', role: 'dialog', label: 'Find connections' }); };
ACT['g-pairs'] = (el) => { gs.pairs = +el.dataset.v; draw(); };
ACT['g-run'] = () => {
  UI.pop = null; const sc = gScope(route.p), todo = GLINKS.filter((l) => l.st === 'hidden' && linkIn(sc, l)), total = gs.pairs, f = gs.find = { key: sc.key, state: 'running', done: 0, total, found: 0 }; gs.tab = 'new'; gs.panel = true; call('POST', '/kb/graph/connections/find', { folders: sc.folders, pairs: total });
  gGo({ l: undefined, n: undefined }, true); const at = todo.map((_, i) => Math.round((i + 1) * total / (todo.length + 1)));
  f.timer = setInterval(() => { if (f.done >= total) { finish(f); return; } f.done++; const i = at.indexOf(f.done); if (i >= 0) { Object.assign(todo[i], { st: 'new', born: performance.now() }); f.found++; } draw(); }, 330); draw();
};
function finish(f) { clearInterval(f.timer); f.state = 'done'; draw(); }
ACT['g-stop'] = () => { finish(gs.find); toast('Stopped. What was found stays'); };

/* ---------------------------------------------------------------- what is drawn */
ACT['g-show'] = (el) => openPop(el, () => `<div class="pop-h"><b>Lines</b></div>${[['found', 'Connections', 'Explained and quoted'], ['text', 'Links in the text', 'Written on the pages'], ['auto', 'Automatic lists', '“Related” and “In folders”']].map(([k, t, s]) => `<div class="pop-r"><span>${t}<small>${s}</small></span>${sw(gs.show[k], 'g-sw', t, `data-v="${k}"`)}</div>`).join('')}`, { key: 'g-show', cls: 'w280', role: 'dialog', label: 'Lines on the graph' });
ACT['g-sw'] = (el) => { gs.show[el.dataset.v] = !gs.show[el.dataset.v]; draw(); };
ACT['g-by'] = (el) => { gs.by = el.dataset.v; gs.pair = null; gs.moved = false; draw(); };
ACT['g-zoom'] = (el) => { gs.moved = true; zoomGraph(+el.dataset.v); };
ACT['g-fit'] = () => { gs.moved = false; fly(fitAll()); };

PAGES.graph = {
  enter: () => { gs.hover = null; },
  top: (p) => { const sc = gScope(p), k = gLinks(sc).length, busy = gs.find?.state === 'running'; return crumb('graph', [{ t: sc.title }]) + tmeta([`<b>${gPages(sc).length}</b> pages`, `<b>${k}</b> ${k === 1 ? 'connection' : 'connections'}`]) + `<span class="sp"></span><button class="btn fill" data-act="g-find"${busy ? ' disabled' : ''}>${ic('git-compare-arrows')}<span>Find connections</span></button>`; },
  mid: graphMid,
  view: (p) => { const sc = gScope(p), pg = GP.get(p.n), fresh = gLinks(sc).filter((l) => l.st === 'new').length;
    return `<div class="view g61" data-k="graph"${gs.panel ? ' data-panel' : ''}><div class="g61-c"><canvas id="gcv" data-keep role="img" aria-label="Pages of ${esc(sc.title)} and the connections between them"></canvas>
      <div class="g61-top">${sc.mode === 'folder' ? seg([['src', 'By material'], ['theme', 'By theme']], gs.by, 'g-by', 'Islands') : ''}<button class="pk sm" data-act="g-show" aria-haspopup="dialog">Lines${ic('chevron-down')}</button></div>
      ${gs.panel ? '' : `<button class="btn line sm g61-op" data-act="g-panel">Connections${fresh ? `<span class="due">${fresh}</span>` : ''}</button>`}
      <div class="g61-leg"><span><i></i>Concept</span><span><i class="m"></i>Note</span><span><i class="s"></i>In two folders</span><span><u></u>Kept</span><span><u class="nw"></u>New</span></div>
      <div class="g61-z"><button class="ib sm" data-act="g-zoom" data-v=".77" aria-label="Zoom out">${ic('minus')}</button><button class="ib sm" data-act="g-zoom" data-v="1.3" aria-label="Zoom in">${ic('plus')}</button><button class="ib sm" data-act="g-fit" aria-label="Show everything" title="Show everything">${ic('maximize-2')}</button></div></div>
      ${gs.panel ? `<aside class="insp" data-k="${pg ? 'pg-' + esc(pg.key) : 'links'}" aria-label="${pg ? esc(pg.t) : 'Connections'}">${pg ? pagePanel(p, sc) : linksPanel(p, sc)}</aside>` : ''}</div>`; },
  after: () => { mountGraph(); const o = $('.lk.open'), b = o?.closest('.insp-in'); if (o && gs.open !== route.p.l) { const r = o.getBoundingClientRect(), v = b.getBoundingClientRect(); if (r.top < v.top || r.bottom > v.bottom - 20) b.scrollTop += r.top - v.top - 60; } gs.open = route.p.l; },
  key: (e) => { if (e.key === 'Escape') tapGraph(null); },
};

/* ---------------------------------------------------------------- vaults: one is open, the others can be compared */
const vaultPages = (v) => [...GP.values()].filter((p) => p.v === v.id).length;
ACT.vault = (el) => openPop(el, () => `<div class="pop-l">Vaults</div>${GV.map((v) => `<button class="mi vr${v.id === gs.active ? ' sel' : ''}" role="menuitemradio" aria-checked="${v.id === gs.active}" data-act="vault-to" data-v="${v.id}">${ic('hard-drive')}<span class="t">${esc(v.name)}<small>${vaultPages(v)} pages · ${v.size}</small></span>${v.id === gs.active ? okMark : gs.later === v.id ? '<span class="n">After recording</span>' : ''}</button>`).join('')}
  <button class="mi vr" role="menuitemradio" aria-checked="false" aria-disabled="true" title="The disk is not connected">${ic('hard-drive')}<span class="t">Work notes<small>Its disk is not connected</small></span></button>
  ${mi('folder-open', 'Open another…', 'vault-other')}${sepLine}${mi('settings', 'Settings', 'vault-go', 'data-v="ai"', '<kbd>⌘ ,</kbd>')}${mi('palette', 'Appearance', 'vault-go', 'data-v="look"')}${mi(isDark() ? 'sun' : 'moon', isDark() ? 'Light theme' : 'Dark theme', 'vault-theme')}`, { key: 'vault', label: 'Vault', cls: 'w280' });
ACT['vault-other'] = () => { closePop(); toast('In the app this opens the folder window of macOS'); };
ACT['vault-to'] = (el) => {
  const v = vaultOf(el.dataset.v); UI.pop = null; if (v.id === gs.active) { gs.later = null; draw(); return; }
  const busy = rec.on ? ['A recording is running', `It is saved to ${vaultOf(gs.active).name}. SKAZ can open ${v.name} as soon as the recording ends.`] : gs.find?.state === 'running' ? ['A search for connections is running', `It reads ${vaultOf(gs.active).name}. SKAZ can open ${v.name} as soon as the search ends.`] : null;
  if (!busy) { switchVault(v); return; }
  ACT['vault-wait'] = () => { gs.later = v.id; closeDialog(); toast(`${v.name} opens when this ends`, 'info', ['Cancel', () => { gs.later = null; }]); };
  openDialog(busy[0], () => `<h3>${busy[0]}</h3><p>${esc(busy[1])}</p><div class="dlg-foot"><span class="sp"></span><button class="btn ghost" data-act="dlg-close">Stay here</button><button class="btn fill" data-act="vault-wait" data-focus>Open it afterwards</button></div>`, { cls: 'small' });
};
function switchVault(v) { UI.toasts = UI.toasts.filter((t) => !t.text.includes('opens when')); gs.active = v.id; gs.later = null; gs.pair = null; gs.find = null; gs.q = ''; gs.unfold.clear(); call('POST', '/kb/library', { id: v.id }); paintVault(); if (route.s === 'graph') gGo({ in: undefined, l: undefined, n: undefined }); else draw(); toast(`${v.name} is open`, 'ok'); }
function paintVault() { const b = $('.vault .t'); if (b) { const v = vaultOf(gs.active); b.innerHTML = `<b>${esc(v.name)}</b><small>On this Mac · ${v.size}</small>`; } }
const wasStop = ACT['rec-stop']; ACT['rec-stop'] = (el, e) => { wasStop(el, e); if (gs.later) switchVault(vaultOf(gs.later)); };
setInterval(() => { if (gs.later && !rec.on && gs.find?.state !== 'running') switchVault(vaultOf(gs.later)); }, 600);
document.addEventListener('DOMContentLoaded', paintVault);
if (innerWidth < 860) gs.panel = false;   // a narrow window opens on the graph, the list is one click away
