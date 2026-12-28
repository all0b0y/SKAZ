/* Explore, split in three: what was found, where it sits among your papers, how the search went.
   App: explore/index.tsx, Radar.tsx, ArticleDetail.tsx. Calls: /kb/explore/findings, /map, /runs, /areas. */
const run = { state: 'running', q: 'carbon leakage evidence', done: 12, total: 31, t0: 112, mine: false };
const ex = { from: '', to: '', undated: true, cur: 'f1', over: '', stage: '', step: '', cell: null, asked: false };
const RECENT = ['heat pump subsidies', 'grid-scale storage costs', 'what drives the ETS price'];
const findOf = (id) => FINDINGS.find((f) => f.id === id);
const openFinds = (o) => FINDINGS.filter((f) => !f.done && (!o || f.origin === o) && (!ex.from || f.year >= +ex.from) && (!ex.to || f.year <= +ex.to));
let runTimer = 0;
function runTick() {
  clearInterval(runTimer);
  runTimer = setInterval(() => {
    if (run.state !== 'running' || document.hidden) return;
    run.done++; run.t0 += 9;
    if (run.done >= run.total) { run.done = run.total; run.state = 'done'; clearInterval(runTimer); toast(`Search for «${clip(run.q, 32)}» is done`, 'ok', ['Open', () => go('explore', run.mine ? { tab: 'how' } : {})]); }
    draw();
  }, 2600);
}
runTick();
function startRun(q) {
  const begin = () => { ex.asked = true; Object.assign(run, { state: 'running', q, done: 0, total: 18, t0: 0, mine: true }); const i = RECENT.indexOf(q); if (i >= 0) RECENT.splice(i, 1); RECENT.unshift(q); RECENT.length = Math.min(RECENT.length, 5); call('POST', '/kb/explore/runs', { query: q }); runTick(); go('explore', { tab: 'how' }); draw(); };
  if (ex.asked) { begin(); return; }
  ACT['run-ok'] = () => { closeDialog(); begin(); };
  openDialog('Search open catalogues?', () => `<h3>Search open catalogues?</h3><p>SKAZ asks OpenAlex, arXiv and Crossref for papers about <b>«${esc(q)}»</b>.</p><ul class="plain"><li>${ic('arrow-up-right')}What leaves this Mac: the topics and paper IDs.</li><li>${ic('shield-check')}What stays: your files, pages and notes. Your agent compares the results here.</li></ul><div class="dlg-foot"><span class="sp"></span><button class="btn ghost" data-act="dlg-close">Cancel</button><button class="btn fill" data-act="run-ok" data-focus>Search</button></div>`, { cls: 'small' });
}
ACT['run-again'] = (el) => startRun(el.dataset.q);
ACT['run-pause'] = () => { run.state = run.state === 'running' ? 'paused' : 'running'; call('POST', '/kb/explore/runs/run-3/' + (run.state === 'running' ? 'continue' : 'pause')); draw(); };
ACT['run-stop'] = () => { run.state = 'done'; run.stopped = true; draw(); };

function findRow(f) {
  const l = `${LABELS[f.label]}${f.on ? ` «${esc(pageById(f.on)?.title || '')}»` : ''}`;
  return `<div class="paper" data-k="${f.id}" data-act="x-pick" data-id="${f.id}"${ex.cur === f.id ? ' aria-current="true"' : ''}><b>${esc(f.title)}</b><span class="meta">${esc(f.meta.replace(' ·', ` · ${f.year} ·`))}</span><span class="why"><span class="lab2" data-l="${f.label}"><i></i>${l}</span>${esc(f.why)}</span>
    ${ex.cur === f.id ? `<span class="abs">${esc(f.abstract)}</span>` : ''}<span class="acts"><button class="btn line sm" data-act="x-add" data-id="${f.id}">Add</button><button class="btn ghost sm" data-act="x-no" data-id="${f.id}">Not now</button></span></div>`;
}
const originTitle = { search: () => `Because you searched <b>«carbon leakage evidence»</b>`, chat: () => `Because a chat searched the web · <b>«${esc(chatById('storage-c')?.title || 'a chat')}»</b>`, wiki: () => 'Because a wiki page has <b>an open question</b>' };
ACT['x-pick'] = (el) => { ex.cur = el.dataset.id; draw(); };
function resolveFind(id, done) {
  const f = findOf(id), rows = openFinds(route.p.o), i = rows.indexOf(f); f.done = done; ex.cur = (rows[i + 1] || rows[i - 1])?.id || ''; ex.over = '';
  call('POST', `/kb/explore/findings/${id}/` + (done === 'added' ? 'materials' : 'dismiss'));
  let m = null; if (done === 'added') { m = M(uid('x'), f.title, 'pdf', openFolder, f.meta.split(' · ')[0], f.year, 'Paper', null, 0, 'Explore', { status: 'processing', progress: 4, step: 'Getting the text', fragments: [{ id: uid('fr'), seg: 1, role: 'p', text: f.abstract, page: 1 }] }); MATERIALS.unshift(m); }
  toast(done === 'added' ? `Added to «${folderName(openFolder)}». Reading has started.` : 'Set aside', done === 'added' ? 'ok' : 'info', ['Undo', () => { f.done = null; if (m) MATERIALS.splice(MATERIALS.indexOf(m), 1); ex.cur = id; draw(); }]);
}
ACT['x-add'] = (el, e) => { e?.stopPropagation(); resolveFind(el.dataset.id, 'added'); };
ACT['x-no'] = (el, e) => { e?.stopPropagation(); resolveFind(el.dataset.id, 'dismissed'); };
ACT['x-year'] = (el) => { yearOf = ex; openPop(el, yearPop(ex), { key: 'x-year', cls: 'w280', align: 'end', label: 'Year', role: 'dialog' }); };

function resultsTab(p) {
  const all = openFinds(p.o); if (!all.length) return waiting() ? empty(3, 'Nothing in these years', 'Papers are waiting, but outside the years you chose.', '<button class="btn line" data-act="x-years-off">Any year</button>') : empty(1, 'Nothing waiting', 'You have been through everything. Search for something in the field on the left, or wait until a chat or a page asks a question.');
  return `<p class="x-keys t-meta"><kbd>J</kbd><kbd>K</kbd> move <kbd>A</kbd> add <kbd>X</kbd> not now</p>` + ['search', 'chat', 'wiki'].map((o) => { const r = all.filter((f) => f.origin === o); return r.length ? `<section class="x-grp"><h3><span>${originTitle[o]()}</span><span class="tnum">${r.length}</span></h3>${list(r.map(findRow).join(''))}</section>` : ''; }).join('');
}
ACT['x-years-off'] = () => { ex.from = ex.to = ''; draw(); };

/* The map: publication year across, share of your wiki that cites it up. Filled = yours, ring = found. Same dots as in the app. */
const STAGES = [['', 'Kept', 6], ['compared', 'Compared', 12], ['topic', 'On topic', 31], ['rules', 'After rules', 109], ['checked', 'Checked', 170]];
function mapDots() {
  const X = (y) => 40 + ((y - 2004) / 23) * 640, Y = (w) => 250 - w * 206, out = [], top = Math.max(...MATERIALS.map((m) => pagesCiting(m.id).length), 1);
  const lib = MATERIALS.filter((m) => !ex.from || m.year >= +ex.from).filter((m) => !ex.to || (m.year ?? 9999) <= +ex.to); let nd = 0;
  const reasons = [['checked', 'Dropped by rules: no abstract or open text'], ['checked', 'Dropped by rules: published before 2010'], ['checked', 'Dropped by rules: a dataset, not a paper'], ['rules', 'Off topic: about aviation, not your folder'], ['rules', 'Off topic: about shipping emissions'], ['topic', 'On topic, not compared yet'], ['compared', 'Already in your wiki']];
  const depth = STAGES.findIndex((s) => s[0] === ex.stage);
  if (depth > 0) for (let i = 0; i < 84; i++) { const [st, why] = reasons[i % 7], yr = 2006 + Math.floor(rand(i + 3) * 19); if (STAGES.findIndex((s) => s[0] === st) > depth) continue; const w = st === 'compared' ? .3 + rand(i) * .4 : st === 'topic' ? .15 + rand(i) * .35 : .02 + rand(i) * .2; out.push({ c: st === 'compared' ? 'cov' : st === 'topic' ? 'topic' : 'drop', x: X(yr + rand(i + 9) * .8), y: Y(w), r: st === 'compared' || st === 'topic' ? 4.5 : 3.2, t: `Example dot · ${why} · ${yr}` }); }
  for (const m of lib) { const w = pagesCiting(m.id).length / top, k = [...m.id].reduce((a, c) => a + c.charCodeAt(0), 0); if (m.year && m.year >= 2004) out.push({ c: 'lib', x: X(m.year + .15 + rand(k) * .7), y: Y(.04 + w * .9), r: 5, id: 'm:' + m.id, t: `${m.title} · ${m.year} · ${plural(pagesCiting(m.id).length, 'page cites it', 'pages cite it')}` }); else if (ex.undated) { out.push({ c: 'non', x: 740 + (nd % 4) * 24, y: 236 - Math.floor(nd / 4) * 24, r: 5, id: 'm:' + m.id, t: `${m.title} · ${m.year ?? 'no date'}` }); nd++; } }
  for (const f of openFinds(route.p.o)) out.push({ c: 'find' + (ex.cur === f.id ? ' on' : ''), x: X(f.year + .4), y: Y(f.w), r: 6.5, id: 'f:' + f.id, t: `${f.title} · ${f.year} · ${LABELS[f.label]}` });
  return { out, X, Y, nd };
}
function mapTab() {
  const { out, X, Y, nd } = mapDots(), f = findOf(ex.cur), sel = f && !f.done ? f : null;
  return `<section class="x-chart x54"><div class="tools-row"><span class="t-meta">Search steps</span>${seg(STAGES.map(([v, l, n]) => [v, `${l} ${n}`]), ex.stage, 'x-stage', 'Which works to show')}<span class="sp"></span></div>
    <svg viewBox="0 0 860 290" role="img" aria-label="Your library and the results by year">${[.25, .5, .75, 1].map((w) => `<line class="gr" x1="40" x2="690" y1="${Y(w)}" y2="${Y(w)}"/>`).join('')}<text x="40" y="${Y(1) - 10}">More of your wiki cites it ↑</text><line class="ax" x1="40" x2="690" y1="256" y2="256"/><line class="ax" x1="726" x2="830" y1="256" y2="256"/>
      ${[2005, 2010, 2015, 2020, 2025].map((y) => `<text x="${X(y)}" y="276" text-anchor="middle">${y}</text>`).join('')}<text x="778" y="276" text-anchor="middle">No date · ${nd}</text>
      ${out.map((d) => `<circle class="${d.c}" cx="${d.x.toFixed(1)}" cy="${d.y.toFixed(1)}" r="${d.r}"/>${`<circle class="hit" cx="${d.x.toFixed(1)}" cy="${d.y.toFixed(1)}" r="11" data-tip="${esc(d.t)}"${d.id ? ` data-act="x-dot" data-id="${d.id}" tabindex="0" role="button" aria-label="${esc(d.t)}"` : ''}/>`}`).join('')}</svg>
    <div class="x54-leg"><span><i></i>In your library</span><span><i class="f"></i>Found, not added</span>${ex.stage ? '<span><i class="c"></i>Already in your wiki</span><span><i class="t"></i>On topic, waiting</span><span><i class="d"></i>Dropped</span>' : ''}</div></section>
    ${sel ? list(findRow(sel)) : '<p class="t-meta">Point at a dot to see what it is. Click a ring to decide about the paper, or a filled dot to open the material.</p>'}`;
}
ACT['x-stage'] = (el) => { ex.stage = el.dataset.v; draw(); };
ACT['x-dot'] = (el) => { const [k, id] = el.dataset.id.split(':'); if (k === 'm') go('materials', { m: id }); else { ex.cur = id; draw(); } };
/* one tooltip for every mark on every chart */
document.addEventListener('pointerover', (e) => { const t = e.target.closest?.('[data-tip]'), tip = $('#tip'); if (!t) { tip.hidden = true; return; } tip.textContent = t.dataset.tip; tip.hidden = false; const r = t.getBoundingClientRect(); tip.style.left = clamp(r.left + r.width / 2 - tip.offsetWidth / 2, 8, innerWidth - tip.offsetWidth - 8) + 'px'; tip.style.top = Math.max(8, r.top - tip.offsetHeight - 8) + 'px'; });

const CMP_PAGES = ['leakage', 'free', 'bca', 'msr-p'];
const CMP = [['f1', [['extends', 'Plants in exposed sectors moved some output after 2013.'], ['extends', 'The effect stopped where free allocation stayed full.'], null, null]], ['f3', [['contradicts', 'Trade data show less leakage than your page says.'], ['contradicts', 'Free allocation made no measurable difference.'], null, null]],
  ['f2', [['extends', 'Leakage for cement at three prices.'], null, ['extends', 'Shows how much of the imports an adjustment covers.'], null]], ['f4', [null, null, ['extends', 'Exporters are left out of the adjustment.'], null]]];
function howTab() {
  const live = run.state === 'running' || run.state === 'paused', mine = run.mine, seen = mine ? 0 : 170;
  const step = (id, t, title, n, body, state) => `<li data-k="st-${id}"${state === 'done' ? ` data-done data-act="x-step" data-id="${id}"` : state === 'wait' ? ' data-s="wait"' : ''} class="${ex.step === id ? 'open' : ''}"><span class="m">${state === 'live' ? spin() : '<i></i>'}</span><time>${t}</time><div class="s"><b>${title}</b>${n ? `<span class="n">${n}</span>` : ''}${state === 'done' ? `<span class="cv">${ic('chevron-right')}</span>` : ''}${body}</div></li>`;
  const at = (n) => (mine ? (run.done > n ? 'done' : run.done === n && live ? 'live' : run.done > n ? 'done' : live ? 'wait' : 'done') : 'done');
  const head = `<div class="tr-h">${run.state === 'running' ? spin() : ic(run.state === 'paused' ? 'pause' : 'circle-check')}${run.state === 'running' ? 'Searching' : run.state === 'paused' ? 'Paused' : 'Finished'}<b class="q">«${esc(run.q)}»</b><span class="note">${mmss(run.t0)} · <b>${run.done} of ${run.total}</b> compared</span>${live ? `<button class="btn line sm" data-act="run-pause">${ic(run.state === 'running' ? 'pause' : 'play')}${run.state === 'running' ? 'Pause' : 'Continue'}</button><button class="btn ghost sm" data-act="run-stop">Stop</button>` : `<button class="btn line sm" data-act="run-again" data-q="${esc(run.q)}">${ic('rotate-ccw')}Search again</button>`}</div>`;
  const words = run.q.split(/\s+/).filter((w) => w.length > 3).slice(0, 4);
  const log = mine ? step('plan', '0:00', 'Plan', plural(words.length, 'topic', 'topics'), `<div class="chips2">${words.map((w) => `<span class="chip2">${esc(w)}</span>`).join('')}</div>`, 'done') + step('ask', '0:04', 'Asked the catalogues', 'not in the mockup', '<span class="why">The app sends the topics to OpenAlex, arXiv and Crossref here. This page has no network, so no paper is found or invented.</span>', at(3))
    + (live ? step('cmp', '', 'Comparing with your wiki', `${run.done} of ${run.total}`, '', run.done > 3 ? 'live' : 'wait') : step('end', mmss(run.t0), 'Nothing to compare', '', '<span class="why">See the first search for what a real result looks like.</span>', 'done'))
    : step('plan', '0:00', 'Plan', '3 topics · 2010–2024', '<span class="why">Split the question into three topics for the catalogues. <q>Your folder is about industry and power, so aviation stays out.</q></span><div class="chips2"><span class="chip2">carbon leakage</span><span class="chip2">EU ETS competitiveness</span><span class="chip2">border carbon adjustment</span></div>', 'done')
    + step('ask', '0:04', 'Asked the catalogues', `${seen} works`, '<div class="req"><span>OpenAlex</span><span>search · 3 topics</span><span>148</span><span>arXiv</span><span>search · 3 topics</span><span>22</span><span>Crossref</span><span>dates for 14 works</span><span>14</span></div><span class="why">Only the topics and paper IDs left your Mac.</span>', 'done')
    + step('rules', '0:11', 'Dropped by rules', '61 of 170', '<span class="why">No abstract or open text 18 · before 2010 9 · not a paper 34</span>', 'done') + step('topic', '0:40', 'Sorted by your areas', '31 of 109 on topic', '<span class="why"><q>Most of the rest are about shipping and aviation, which your folder doesn’t cover.</q></span>', 'done')
    + step('cmp', '1:52', 'Compared with your wiki', `${run.done} of ${run.total}`, live ? `<div class="live">Now: <b>«Is leakage real? Revisiting the trade evidence»</b> against your page <b>Free allocation</b></div>` : '<span class="why">Every paper on topic was compared claim by claim.</span>', live ? 'live' : 'done')
    + step('new', '', 'Check what’s really new', '', '<span class="why">For the new ones only. Uses your model, about 4 requests.</span>', live ? 'wait' : 'done');
  const pick = ex.cell && CMP[ex.cell[0]]?.[1][ex.cell[1]], sym = { extends: '+', contradicts: '−', covered: '=' };
  const table = mine ? '' : `<div class="sec flat">Claims, compared<span class="note">Click a mark to read the claim</span></div><table class="cmpt"><thead><tr><th>Found</th>${CMP_PAGES.map((id) => `<th class="pg2"><span>${esc(pageById(id)?.title || '')}</span></th>`).join('')}</tr></thead><tbody>${CMP.map(([id, cells], r) => { const f = findOf(id); return `<tr><td class="p"><b>${esc(f.title)}</b><small>${f.year} · ${f.done === 'added' ? 'added' : f.done ? 'set aside' : f.meta.split(' · ')[1]}</small></td>${cells.map((c, i) => `<td class="c">${c ? `<button class="mk" data-l="${c[0]}" data-act="x-cell" data-r="${r}" data-c="${i}" aria-pressed="${ex.cell?.[0] === r && ex.cell?.[1] === i}" aria-label="${c[0]}">${sym[c[0]]}</button>` : '<span class="mk" data-l="none">·</span>'}</td>`).join('')}</tr>`; }).join('')}</tbody></table>
    <div class="cmpt-leg"><span><span class="mk" data-l="extends">+</span>extends your page</span><span><span class="mk" data-l="contradicts">−</span>contradicts it</span></div>${pick ? `<div class="cmpt-say"><b>${LABELS[pick[0]]} «${esc(pageById(CMP_PAGES[ex.cell[1]]).title)}».</b> ${esc(pick[1])}</div>` : ''}`;
  return `<section class="tr">${head}<ol class="tr-log">${log}</ol></section>${table}`;
}
ACT['x-step'] = (el) => { ex.step = ex.step === el.dataset.id ? '' : el.dataset.id; draw(); };
ACT['x-cell'] = (el) => { ex.cell = [+el.dataset.r, +el.dataset.c]; draw(); };
PAGES.explore = {
  top: () => crumb('explore') + tmeta(['Papers you don’t have yet', `<b>${waiting()}</b> waiting`]),
  mid: (p) => { const n = (o) => FINDINGS.filter((f) => !f.done && f.origin === o).length, live = run.state === 'running' || run.state === 'paused'; const o = (id, i, l, c) => row({ icon: i, text: l, right: c, to: `explore${id ? `?o=${id}` : ''}`, cur: p.tab !== 'how' && (p.o || '') === id });
    return (live ? lbl('Searching now') + list(row({ icon: run.state === 'running' ? spin() : 'pause', text: `«${run.q}»`, right: `${run.done} / ${run.total}`, to: 'explore?tab=how', cur: p.tab === 'how' })) : '') + lbl('Results') + list(o('', 'compass', 'All', waiting()) + o('search', 'search', 'Your search', n('search')) + o('chat', 'message-circle', 'From chats', n('chat')) + o('wiki', 'book-open', 'Wiki gaps', n('wiki')))
      + lbl('Recent searches') + list(RECENT.map((q) => row({ icon: 'history', text: q, act: 'run-again', data: `data-q="${esc(q)}"` })).join('')) + '<div class="foot">SKAZ looks for papers only when you search here, a chat searches the web, or a wiki page has an open question.</div>'; },
  view: (p) => { const tab = p.tab || 'found', q = (t) => `explore?${new URLSearchParams({ ...(p.o ? { o: p.o } : {}), ...(t === 'found' ? {} : { tab: t }) })}`;
    return `<div class="view pg" data-scroll data-k="ex-${tab}"><div class="pg-in">${root.dataset.side === 'closed' ? `<form class="x-search" data-act="bc-find">${ic('search')}<input data-in="bc" value="${esc(bcQuery)}" placeholder="Find new sources about…" aria-label="Find new sources about"><button class="btn line sm">Search</button></form>` : ''}
      <div class="tabs-r"><div class="tabs" role="tablist">${[['found', 'Results', waiting()], ['map', 'Map', ''], ['how', 'How it searched', '']].map(([t, l, n]) => `<button role="tab" data-go="${q(t)}" aria-selected="${tab === t}">${l}${n ? `<span class="n">${n}</span>` : ''}</button>`).join('')}</div><span class="sp"></span>${tab === 'how' ? '' : pick('x-year', '', ex.from || ex.to ? (ex.from && ex.to ? `${ex.from}–${ex.to}` : ex.from ? `Since ${ex.from}` : `Until ${ex.to}`) : 'Any year', 'x-year')}</div>
      ${{ found: resultsTab, map: mapTab, how: howTab }[tab]?.(p) ?? ''}</div></div>`; },
  key: (e) => { if (typing() || route.p.tab === 'how' || e.metaKey || e.ctrlKey) return; const rows = ['search', 'chat', 'wiki'].flatMap((o) => openFinds(route.p.o).filter((f) => f.origin === o)), i = rows.findIndex((f) => f.id === ex.cur), k = e.key.toLowerCase(); const d = { j: 1, k: -1, arrowdown: 1, arrowup: -1 }[k];
    if (d && rows.length) { e.preventDefault(); ex.cur = rows[clamp(i + d, 0, rows.length - 1)].id; draw(); after(() => $(`#sheet [data-k="${ex.cur}"]`)?.scrollIntoView({ block: 'nearest' })); } else if ((k === 'a' || k === 'x') && rows[i]) resolveFind(rows[i].id, k === 'a' ? 'added' : 'dismissed'); },
};
