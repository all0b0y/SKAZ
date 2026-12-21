/* Start page, composer and conversations. App: composer/index.tsx (Home, Composer), chats/*. Calls: chatRequest ops create, send, stop, queue, retry,
   rename, interactions.answer, product.decide, saveAnswer; /kb/chats, /kb/chats/archived. */
const drafts = {};
const draftOf = (key) => (drafts[key] ??= { text: '', refs: [] });
const focusState = { mode: 'library', web: 'ask', window: 'any', only: [], never: ['spam.example'] };
const agent = { engine: 'claude_code', model: 'opus', effort: 'medium', stars: ['claude_code:opus', 'codex:default'] };
const agentOf = (id) => AGENTS.find((a) => a[0] === id);
const modelName = () => agentOf(agent.engine)[4].find((m) => m[0] === agent.model)?.[1] || agentOf(agent.engine)[1];
const chatKey = () => route.p.c || 'new';
let openTabs = ['carbon', 'storage-c'], allChats = false, chatQuery = '', find = null;

/* ---------------------------------------------------------------- composer: the same one on the start page and in a chat */
function focusLabel() {
  const { mode, only } = focusState;
  return only.length === 1 ? only[0].title : only.length ? `${only.length} places` : MODES[mode][2] === 'Agent' ? 'No library' : MODES[mode][2];
}
function composer(home) {
  const key = chatKey(), d = draftOf(key), c = chatById(key), has = d.text.trim() || d.refs.length;
  const state = c?.state === 'answering' ? (has ? ['list-plus', 'Queue'] : ['square', 'Stop']) : ['arrow-up', 'Send'];
  const [, name, mark] = agentOf(agent.engine);
  return `<div class="cmp${home ? ' home' : ''}" data-k="cmp">
    ${c?.queue?.length ? `<div class="cmp-q">${ic('list-plus')}<span class="t">${esc(c.queue[0])}</span><span class="t-meta">after this answer</span><button class="ib sm" data-act="queue-del" aria-label="Remove from queue">${ic('x')}</button></div>` : ''}
    ${d.refs.length ? `<div class="cmp-refs">${d.refs.map((r, i) => `<span class="tag">${ic(r.icon)}<span class="t">${esc(r.title)}</span><button data-act="ref-del" data-i="${i}" aria-label="Remove ${esc(r.title)}">${ic('x')}</button></span>`).join('')}</div>` : ''}
    <textarea class="cmp__field" id="cmp-field" data-in="cmp" rows="1" placeholder="${home ? MODES[focusState.mode][3] : 'Reply… · @ to reference · / for tools'}" aria-label="Message">${esc(d.text)}</textarea>
    <div class="cmp-bar"><button class="ib sm" data-act="attach" aria-label="Reference a material" title="Reference a material">${ic('plus')}</button>
      <button class="cmp-chip" data-act="focus-pop" aria-haspopup="dialog" title="What this chat answers from">${ic('focus')}<span class="t">${esc(focusLabel())}</span></button>
      <button class="cmp-chip bare" data-act="tools-pop" aria-haspopup="dialog">${ic('wrench')}Tools</button><span class="sp"></span>
      <button class="cmp-chip bare" data-act="agent-pop" aria-haspopup="dialog" title="Agent, model and reasoning">${brandMark(mark)}<span class="t">${modelName() === name ? name : modelName()}</span><span class="t-meta">${EFFORT.find((e) => e[0] === agent.effort)[1]}</span></button>
      <button class="cmp-go" data-act="cmp-go" aria-label="${state[1]}" title="${state[1]}"${!has && c?.state !== 'answering' ? ' aria-disabled="true"' : ''}>${ic(state[0])}</button></div></div>`;
}
INPUT.cmp = (v, el) => {
  const d = draftOf(chatKey()), was = !!d.text.trim(); d.text = v;
  const left = v.slice(0, el.selectionStart), at = left.match(/(^|\s)@([^\s@]*)$/), slash = left.match(/^\/(\S*)$/);
  if (at) hintPop('@', at[2], el); else if (slash) hintPop('/', slash[1], el); else if (isPop('hint')) UI.pop = null;
  if (was !== !!v.trim() || at || slash || UI.pop === null) draw();
};
/* «@» and «/» share one list above the field: arrows, Enter, Esc */
const hintable = (q) => {
  const w = q.toLowerCase();
  return [...WIKI.map((p) => ({ kind: 'page', id: p.id, title: p.title, icon: PKIND[p.kind][0], sub: PKIND[p.kind][1] })), ...MATERIALS.map((m) => ({ kind: 'material', id: m.id, title: m.title, icon: KIND[m.kind][0], sub: KIND[m.kind][1] })),
    ...FOLDERS.map((f) => ({ kind: 'folder', id: f.id, title: f.name, icon: 'folder', sub: 'Folder' }))].filter((x) => x.title.toLowerCase().includes(w));
};
function hintPop(sign, q, el) {
  const items = sign === '@' ? hintable(q).slice(0, 7) : TOOLS.filter((t) => t[4] && t[1].toLowerCase().includes(q.toLowerCase())).map((t) => ({ title: t[1], sub: t[0] === 'mcp' ? 'Connection' : 'Skill', icon: t[0] === 'mcp' ? 'plug' : 'wand-sparkles', tool: true }));
  if (!items.length) { if (isPop('hint')) UI.pop = null; return; }
  let i = 0; const r = el.closest('.cmp').getBoundingClientRect();
  const take = (n) => {
    const x = items[n], d = draftOf(chatKey()), caret = el.selectionStart, left = el.value.slice(0, caret).replace(sign === '@' ? /@[^\s@]*$/ : /^\/\S*$/, x.tool ? `/${x.title} ` : ''), rest = el.value.slice(caret);
    if (!x.tool && !d.refs.some((y) => y.id === x.id)) d.refs.push(x);
    d.text = el.value = left + rest; UI.pop = null; draw(); after(() => { el.focus(); el.setSelectionRange(left.length, left.length); });
  };
  ACT['hint-take'] = (b) => take(+b.dataset.i);
  UI.pop = { key: 'hint', rect: r, side: 'top', cls: 'w340', role: 'listbox', label: sign === '@' ? 'Reference' : 'Tools', html: () => `<div class="pop-l">${sign === '@' ? 'Reference' : 'Tools'}</div>` + items.map((x, n) => mi(x.icon, x.title, 'hint-take', `data-i="${n}"`, `<span class="n">${x.sub}</span>`).replace('class="mi"', `class="mi${n === i ? ' on' : ''}"`)).join(''),
    keys: (e) => { if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { i = (i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length; draw(); return true; } if (e.key === 'Enter' || e.key === 'Tab') { take(i); return true; } return false; } };
}
ACT['ref-del'] = (el) => { draftOf(chatKey()).refs.splice(+el.dataset.i, 1); draw(); };
let attachQ = '';
INPUT.attach = (v) => { attachQ = v; draw(); };
ACT.attach = (el) => { attachQ = ''; openPop(el, () => `<label class="sfield">${ic('search')}<input data-in="attach" data-focus placeholder="A page, a material, a folder" aria-label="Find something to reference"></label>
  <div class="pop-s">${hintable(attachQ).slice(0, 8).map((x) => mi(x.icon, x.title, 'attach-take', `data-id="${x.id}" data-kind="${x.kind}"`, `<span class="n">${x.sub}</span>`)).join('') || '<p class="pop-n">Nothing matches.</p>'}</div>${sepLine}${mi('file-up', 'Add a new material…', 'intake')}`, { key: 'attach', cls: 'w340', side: 'top', label: 'Reference a material', role: 'dialog' }); };
ACT['attach-take'] = (el) => { const x = hintable('').find((y) => y.id === el.dataset.id && y.kind === el.dataset.kind), d = draftOf(chatKey()); if (!d.refs.some((r) => r.id === x.id)) d.refs.push(x); closePop(); after(() => $('#cmp-field')?.focus()); };

/* focus: what the chat answers from */
let focusQ = '';
INPUT.focusq = (v) => { focusQ = v; draw(); };
ACT['focus-pop'] = (el) => { focusQ = ''; openPop(el, focusHTML, { key: 'focus', cls: 'w400', side: 'top', label: 'Focus', role: 'dialog' }); };
function focusHTML() {
  const f = focusState, hits = focusQ.trim() ? hintable(focusQ).filter((x) => !f.only.some((o) => o.id === x.id)).slice(0, 4) : [];
  const n = { library: `${MATERIALS.length + WIKI.length} items`, materials: plural(MATERIALS.length, 'material', 'materials'), wiki: plural(WIKI.length, 'page', 'pages'), agent: 'No library' };
  return `<div class="pop-h"><b>Focus</b><small>What this chat answers from</small><button class="btn ghost sm" data-act="focus-reset">Reset</button></div>
    <div class="fmodes" role="radiogroup" aria-label="Answer from">${Object.entries(MODES).map(([id, [, i, l]]) => `<button role="radio" aria-checked="${f.mode === id}" data-act="focus-mode" data-v="${id}">${ic(i)}<b>${l}</b><small>${n[id]}</small></button>`).join('')}</div>
    ${f.mode === 'agent' ? '<p class="pop-n">The agent answers without your library.</p>' : `<div class="pop-l">Only these</div>
    ${f.only.length ? `<div class="cmp-refs">${f.only.map((o, i) => `<span class="tag">${ic(o.kind === 'folder' ? 'folder' : 'file-text')}<span class="t">${esc(o.title)}</span><button data-act="only-del" data-i="${i}" aria-label="Remove">${ic('x')}</button></span>`).join('')}</div>` : ''}
    <label class="sfield">${ic('plus')}<input data-in="focusq" value="${esc(focusQ)}" data-force placeholder="Add a folder, material or page" aria-label="Add to focus"></label>
    ${hits.map((x) => mi(x.icon, x.title, 'only-add', `data-id="${x.id}" data-kind="${x.kind}"`, `<span class="n">${x.sub}</span>`)).join('')}`}
    <div class="pop-l">Web search</div><div class="pop-r">${seg([['ask', 'Ask each time'], ['allow', 'Allow'], ['off', 'Off']], f.web, 'focus-web', 'Web search')}</div>
    ${f.web !== 'off' ? `<div class="pop-r">${seg([['any', 'Any time'], ['5y', 'Last 5 years'], ['1y', 'Last year']], f.window, 'focus-window', 'Time window')}</div>` : ''}`;
}
/** Focus belongs to a chat: before the first message there is nothing to save it to, it goes along with `send`. */
function saveRules() { if (route.p.c) call('PUT', `/kb/chats/${route.p.c}/search-rules`, { web: focusState.web, window: focusState.window, only: focusState.only.map((x) => x.id) }); }
ACT['focus-mode'] = (el) => { focusState.mode = el.dataset.v; if (el.dataset.v !== 'library') focusState.only = []; saveRules(); draw(); };
ACT['focus-web'] = (el) => { focusState.web = el.dataset.v; saveRules(); draw(); };
ACT['focus-window'] = (el) => { focusState.window = el.dataset.v; saveRules(); draw(); };
ACT['focus-reset'] = () => { Object.assign(focusState, { mode: 'library', web: 'ask', window: 'any', only: [] }); saveRules(); draw(); };
ACT['only-add'] = (el) => { const x = hintable('').find((y) => y.id === el.dataset.id && y.kind === el.dataset.kind); focusState.only.push(x); focusQ = ''; saveRules(); draw(); };
ACT['only-del'] = (el) => { focusState.only.splice(+el.dataset.i, 1); saveRules(); draw(); };

ACT['tools-pop'] = (el) => openPop(el, () => `<div class="pop-h"><b>Tools</b><small>A chat asks before a tool acts</small></div>${TOOLS.map((t, i) => `<div class="pop-r"><span>${esc(t[1])}<small>${t[0] === 'mcp' ? plural(t[3], 'tool', 'tools') : 'Skill'} · ${esc(t[2])}</small></span>${sw(t[4], 'tool-sw', t[1], `data-i="${i}"`)}</div>`).join('')}${sepLine}${mi('settings', 'Manage tools', 'vault-go', 'data-v="skills"')}`,
  { key: 'tools', cls: 'w340', side: 'top', label: 'Tools', role: 'dialog' });
ACT['tool-sw'] = (el) => { const t = TOOLS[+el.dataset.i]; t[4] = !t[4]; call('PATCH', `/kb/settings/tools/${t[1]}`, { enabled: t[4] }); draw(); };

const saveChoice = () => { call('PUT', '/kb/chats/last-choice', { engine: agent.engine, model: agent.model, effort: agent.effort }); draw(); };
/* agent, model, reasoning */
ACT['agent-pop'] = (el) => openPop(el, () => {
  const a = agentOf(agent.engine);
  return `<div class="pk3"><div><div class="pop-l">Agent</div>${AGENTS.map((x) => `<button class="mi${x[0] === agent.engine ? ' sel' : ''}" data-act="agent-set" data-v="${x[0]}">${brandMark(x[2])}<span class="t">${x[1]}</span>${x[5] ? '' : '<span class="n">Sign in</span>'}</button>`).join('')}</div>
    <div><div class="pop-l">Model</div>${a[4].map(([id, l]) => `<div class="mi-w"><button class="mi${id === agent.model ? ' sel' : ''}" data-act="model-set" data-v="${id}"><span class="t">${l}</span>${id === agent.model ? okMark : ''}</button><button class="ib sm star" aria-pressed="${agent.stars.includes(a[0] + ':' + id)}" data-act="star" data-v="${a[0]}:${id}" aria-label="Favorite">${ic('star')}</button></div>`).join('') || '<p class="pop-n">Sign in to choose a model.</p>'}</div>
    <div><div class="pop-l">Reasoning</div>${EFFORT.map(([id, l]) => `<button class="mi${id === agent.effort ? ' sel' : ''}" data-act="effort-set" data-v="${id}"><span class="t">${l}</span>${id === agent.effort ? okMark : ''}</button>`).join('')}</div></div>
    <p class="pop-n">${EFFORT.find((e) => e[0] === agent.effort)[2]}</p>`;
}, { key: 'agent', cls: 'w560', side: 'top', align: 'end', label: 'Agent, model and reasoning', role: 'dialog' });
ACT['agent-set'] = (el) => { const a = agentOf(el.dataset.v); if (!a[5]) { closePop(); go('settings', { tab: 'ai', row: 'agent-opencode' }); return; } agent.engine = a[0]; agent.model = a[4][0][0]; saveChoice(); };
ACT['model-set'] = (el) => { agent.model = el.dataset.v; saveChoice(); };
ACT['effort-set'] = (el) => { agent.effort = el.dataset.v; saveChoice(); };
ACT.star = (el) => { const v = el.dataset.v, i = agent.stars.indexOf(v); if (i < 0) agent.stars.push(v); else agent.stars.splice(i, 1); call('PATCH', '/kb/agents/prefs/models', { model: v, starred: i < 0 }); draw(); };

/* ---------------------------------------------------------------- the mock agent: it can only quote the demo library */
const STOP = new Set('what when where which that this with from does have about into your they them than then will would could should there their were been being because between over under after before how why who the and for are was did'.split(' '));
const wordsOf = (t) => t.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter((w) => w.length > 2 && !STOP.has(w)).map((w) => w.replace(/(ies|es|s|ing|ed)$/, ''));
function answerFor(q, refs) {
  const { mode, only } = focusState, words = wordsOf(q), scope = [...only, ...refs];
  if (mode === 'agent') return { steps: [], a: ['In this mode nothing from your library is sent. The mockup has no model behind it, so there is no answer here, only its place.'] };
  const allowed = (p) => !scope.length || scope.some((x) => (x.kind === 'page' ? x.id === p.id : p.blocks.some((b) => b.citations.some((c) => (x.kind === 'folder' ? matById(c.material_id)?.folder_id === x.id : c.material_id === x.id)))));
  const ranked = WIKI.filter((p) => p.kind !== 'overview' && allowed(p)).map((p) => {
    const title = p.title.toLowerCase(), text = p.blocks.map((b) => b.section + ' ' + b.text).join(' ').toLowerCase();
    return { p, n: words.reduce((s, w) => s + (title.includes(w) ? 5 : 0) + (text.includes(w) ? 1 : 0), 0) + (scope.length ? .5 : 0) };
  }).filter((x) => x.n > 0).sort((a, b) => b.n - a.n);
  if (!ranked.length) return { steps: [['file-search', 'Searched the library', 'nothing matched']], a: null };
  const said = (b) => b.text + ' ' + b.citations.map((c) => `[${c.material_id}:${c.seg}]`).join(' ');
  const [one, two] = ranked.map((x) => x.p), claims = one.blocks.filter((b) => b.citations.length).slice(0, 4);
  const mats = [...new Set(claims.flatMap((b) => b.citations.map((c) => c.material_id)))];
  return { steps: [['file-search', 'Searched the library', `${ranked.length} pages matched`], [PKIND[one.kind][0], `Read «${one.title}»`, 'wiki'], ...mats.slice(0, 2).map((id) => [KIND[matById(id).kind][0], `Read «${matById(id).title}»`, KIND[matById(id).kind][1]])],
    a: [one.summary, ...(claims.length > 1 ? [claims.map((b) => `- **${b.section || 'Note'}.** ${said(b)}`).join('\n')] : claims.map(said)), ...(one.disputed ? ['The sources do not agree here, so treat the numbers as a range and check both.'] : []),
      ...(two && ranked[1].n > 1 ? [`Related, from «${two.title}»: ${said(two.blocks.find((b) => b.citations.length) || two.blocks[0])}`] : [])] };
}
const streams = new Map();
const fullText = (t) => (t.a || []).join('\n\n');
function runTurn(c, t) {
  t.live = true; t.shown = 0; t.stepN = 0; t.t0 = Date.now(); c.state = 'answering';
  clearInterval(streams.get(c.id));
  let wait = 0;
  const timer = setInterval(() => {
    if (t.stepN < t.steps.length) { if (++wait > 9) { wait = 0; t.stepN++; } }
    else if (t.a === null) { clearInterval(timer); offerWeb(c, t); }
    else { const full = fullText(t); t.shown = Math.min(full.length, t.shown + 7); if (t.shown === full.length) { clearInterval(timer); finishTurn(c, t); } }
    if (route.s === 'chats' && route.p.c === c.id) { const s = $('.thread'); const stick = s && s.scrollHeight - s.scrollTop - s.clientHeight < 90; draw(); if (stick) after(() => { s.scrollTop = s.scrollHeight; }); }
  }, 70);
  streams.set(c.id, timer); draw();
}
function finishTurn(c, t) {
  t.live = false; t.secs = Math.max(1, Math.round((Date.now() - t.t0) / 1000)); c.state = '';
  if (c.queue?.length) { const q = c.queue.shift(); ask(c, q, []); } else if (route.p.c !== c.id) toast(`«${clip(c.title, 40)}» is answered`, 'ok', ['Open', () => go('chats', { c: c.id })]);
  draw();
}
function offerWeb(c, t) {
  t.a = [];
  if (focusState.web === 'ask') { t.live = false; t.ask = { id: 'web', web: true, prompt: 'Your library has nothing on this. Search the web?', options: [['once', 'Allow once'], ['chat', 'Allow in this chat'], ['no', 'Don’t search']] }; c.state = 'waiting'; draw(); return; }
  t.a = [focusState.web === 'off' ? 'I found nothing about this in your library, and web search is off for this chat.' : 'I found nothing about this in your library. The mockup doesn’t reach the web, so in the app the search card and its pages would be here.']; t.shown = 0; t.steps.push(...(focusState.web === 'off' ? [] : [['globe', 'Searched the web', 'not in the mockup']])); runTurn(c, t);
}
function ask(c, q, refs) { const r = answerFor(q, refs); const t = { q, refs, steps: r.steps, a: r.a }; c.turns.push(t); call('chat', 'send', { chatId: c.id, text: q, focus: focusState.mode, refs: (refs || []).map((x) => x.id) }); c.days = 0; CHATS.splice(CHATS.indexOf(c), 1); CHATS.unshift(c); runTurn(c, t); after(() => { const s = $('.thread'); if (s) s.scrollTop = s.scrollHeight; }); }
function sendMessage(text, refs = []) {
  let c = chatById(route.s === 'chats' ? route.p.c : '');
  if (c?.state === 'answering') { (c.queue ??= []).push(text); call('chat', 'send', { chatId: c.id, text, queued: true }); draw(); return; }
  const box = $('.cmp')?.getBoundingClientRect(), fresh = !c;
  if (fresh) { c = { id: uid('chat'), title: clip(text, 48), state: '', days: 0, folder: openFolder, turns: [] }; CHATS.unshift(c); zoo?.leaveNow?.(); }
  ask(c, text, refs);
  if (fresh) { go('chats', { c: c.id }); if (box && !calm()) setTimeout(() => { const el = $('.cmp'); if (!el) return; const b = el.getBoundingClientRect(); el.animate([{ transform: `translate(${box.left - b.left + (box.width - b.width) / 2}px, ${box.top - b.top}px)` }, { transform: 'none' }], { duration: 420, easing: 'cubic-bezier(.16,1,.3,1)' }); }, 30); }
}
ACT['cmp-go'] = () => {
  const key = chatKey(), d = draftOf(key), c = chatById(key);
  if (!d.text.trim() && !d.refs.length) { if (c?.state === 'answering') stopTurn(c); return; }
  const text = d.text.trim() || `Tell me about «${d.refs[0].title}»`, refs = d.refs; drafts[key] = { text: '', refs: [] };
  const f = $('#cmp-field'); if (f) f.value = '';
  sendMessage(text, refs);
};
function stopTurn(c) { call('chat', 'stop', { chatId: c.id }); clearInterval(streams.get(c.id)); const t = c.turns.at(-1); t.live = false; t.stopped = true; t.a = [fullText(t).slice(0, t.shown)]; c.state = ''; draw(); }
ACT['queue-del'] = () => { call('chat', 'queueDelete', { chatId: route.p.c }); chatById(route.p.c).queue.shift(); draw(); };
/** Any «Ask about…» in the app: a new chat with the thing referenced and the question ready to send. */
function askAbout(ref, text = '') { drafts.new = { text, refs: ref ? [ref] : [] }; UI.pop = null; UI.session = null; UI.dlg = []; UI.reader = null; go('chats'); after(() => { const f = $('#cmp-field'); if (f) { f.value = text; f.focus(); f.setSelectionRange(text.length, text.length); } }); }
const refOf = (kind, id) => hintable('').find((x) => x.kind === kind && x.id === id);

/* ---------------------------------------------------------------- answers */
const segOf = (m, seg) => m.fragments.find((f) => f.seg === Number(seg));
const placeOf = (m, seg) => { const f = segOf(m, seg); return !f ? '' : f.start !== undefined ? mmss(f.start) : m.kind === 'slides' ? `slide ${f.page}` : m.pages ? `p. ${f.page}` : `¶ ${f.seg}`; };
const citeBtn = (n, id, seg) => { const m = matById(id); return `<button class="cite" data-act="cite" data-id="${id}" data-seg="${seg}" title="${esc(m.title)} · ${placeOf(m, seg)}">${n}</button>`; };
ACT.cite = (el, e) => { e.stopPropagation(); UI.reader = { kind: 'material', id: el.dataset.id, seg: el.dataset.seg }; draw(); after(() => $('#aside .hot')?.scrollIntoView({ block: 'center' })); };
function richText(text, order) {
  const inline = (s) => esc(s).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>').replace(/\s?\[([\w-]+):(\d+)\]/g, (_, id, n) => { if (!order.includes(id)) order.push(id); return citeBtn(order.indexOf(id) + 1, id, n); });
  const half = text.replace(/\s?\[[^\]]*$/, ''), whole = (half.match(/\*\*/g) || []).length % 2 ? half.replace(/\*\*(?!.*\*\*)([^]*)$/, '$1') : half;   // a mark that is still being written stays hidden
  return whole.split('\n\n').filter(Boolean).map((p) => (p.startsWith('- ') ? `<ul>${p.split('\n').map((l) => `<li>${inline(l.replace(/^- /, ''))}</li>`).join('')}</ul>` : `<p>${inline(p)}</p>`)).join('');
}
const openSrc = new Set(), openWork = new Set();
function turnHTML(c, t, i) {
  const key = `${c.id}-${i}`, order = [], text = t.live ? fullText(t).slice(0, t.shown ?? 0) : fullText(t);
  const body = richText(text, order), steps = t.live ? t.steps.slice(0, t.stepN ?? 0) : t.steps || [], next = t.live && (t.stepN ?? 0) < t.steps.length ? t.steps[t.stepN ?? 0] : null;
  const work = steps.length && !t.live ? `<button class="work" data-act="work" data-id="${key}" aria-expanded="${openWork.has(key)}">${steps.map((s) => ic(s[0])).slice(0, 3).join('')}<span>${t.ask && !t.secs ? 'Looked around' : `Worked for ${t.secs ?? 6} s`}</span>${ic('chevron-right', 'cv')}</button>` : '';
  const stepList = (t.live && steps.length) || openWork.has(key) ? `<ol class="steps">${steps.map((s) => `<li>${ic(s[0])}<span>${esc(s[1])}</span><small>${esc(s[2])}</small></li>`).join('')}</ol>` : '';
  return `<article class="turn" data-k="${key}"><div class="you">${esc(t.q)}${t.refs?.length ? `<span class="you-refs">${t.refs.map((r) => `<span class="tag">${ic(r.icon)}${esc(r.title)}</span>`).join('')}</span>` : ''}</div>
    ${work}${stepList}${next ? `<div class="working">${spin()}${esc(next[1].replace(/^Searched/, 'Searching').replace(/^Read/, 'Reading'))}…</div>` : t.live && !text ? `<div class="working">${spin()}Writing…</div>` : ''}
    <div class="ans">${body}${t.live && text ? '<span class="caret"></span>' : ''}</div>${t.ask ? askCard(c, t) : ''}
    ${t.stopped ? '<p class="t-meta stop">Stopped. The text above is what was written.</p>' : ''}
    ${!t.live && !t.ask && text ? `<div class="acts">${order.length ? `<button class="btn ghost sm" data-act="src" data-id="${key}" aria-expanded="${openSrc.has(key)}">${ic('book-open')}${plural(order.length, 'source', 'sources')}${ic('chevron-down', 'cv2')}</button>` : ''}<span class="sp"></span>
      <button class="ib sm" data-act="ans-copy" data-i="${i}" title="Copy" aria-label="Copy">${ic('copy')}</button><button class="ib sm" data-act="ans-note" data-i="${i}" title="Save as a note" aria-label="Save as a note">${ic('bookmark-plus')}</button>
      <button class="ib sm" data-act="ans-cards" data-i="${i}" title="Make cards" aria-label="Make cards">${ic('layers')}</button><button class="ib sm" data-act="ans-retry" data-i="${i}" title="Answer again" aria-label="Answer again">${ic('rotate-ccw')}</button></div>
      ${openSrc.has(key) ? list(order.map((id, n) => { const m = matById(id); return row({ icon: `<span class="cite still">${n + 1}</span>`, text: m.title, right: `${KIND[m.kind][1]}${m.year ? ` · ${m.year}` : ''}`, act: 'src-open', data: `data-id="${id}"` }); }).join(''), 'srcs') : ''}` : ''}</article>`;
}
ACT.work = (el) => { const k = el.dataset.id; openWork.has(k) ? openWork.delete(k) : openWork.add(k); draw(); };
ACT.src = (el) => { const k = el.dataset.id; openSrc.has(k) ? openSrc.delete(k) : openSrc.add(k); draw(); };
ACT['src-open'] = (el) => { UI.reader = { kind: 'material', id: el.dataset.id }; draw(); };
const turnOf = (el) => chatById(route.p.c).turns[+el.dataset.i];
const plainOf = (t) => fullText(t).replace(/\s?\[[\w-]+:\d+\]/g, '').replace(/\*\*/g, '');
ACT['ans-copy'] = (el) => { navigator.clipboard?.writeText(plainOf(turnOf(el))).then(() => toast('Copied', 'ok'), () => toast('The browser did not allow copying', 'error')); };
ACT['ans-retry'] = (el) => { const c = chatById(route.p.c), t = turnOf(el); if (c.state) return; call('chat', 'retry', { chatId: c.id }); const r = answerFor(t.q, t.refs || []); if (r.a) Object.assign(t, { steps: r.steps, a: r.a }); t.stopped = false; runTurn(c, t); };
ACT['ans-note'] = (el) => {
  const t = turnOf(el), cites = [...fullText(t).matchAll(/\[([\w-]+):(\d+)\]/g)].map(([, material_id, seg]) => ({ material_id, seg: +seg }));
  const id = uid('note'), text = plainOf(t).replace(/^- /gm, '');
  WIKI.unshift({ id, kind: 'note', title: clip(t.q.replace(/\?$/, ''), 60), summary: clip(text.split('\n')[0], 120), updated_at: NOW, by: 'user', links: [], blocks: [{ id: id + '-0', section: '', text: clip(text.split('\n')[0], 120), citations: [] }, ...text.split(/\n+/).filter(Boolean).map((x, n) => ({ id: `${id}-${n + 1}`, section: n ? '' : 'From the chat', text: x, citations: n === 0 ? cites.slice(0, 3) : [] }))], chats: [route.p.c] });
  call('chat', 'saveAnswer', { chatId: route.p.c });
  toast('Saved to the wiki as a note', 'ok', ['Open', () => go('wiki', { p: id })]);
};
ACT['ans-cards'] = (el) => { const ids = [...new Set([...fullText(turnOf(el)).matchAll(/\[([\w-]+):/g)].map((x) => x[1]))]; openNewDeck(ids.slice(0, 2).map((id) => refOf('material', id))); };

/* a question from the agent, or a request for permission: one card, number keys work */
function askCard(c, t) {
  const a = t.ask;
  return `<section class="askc" aria-label="The agent is asking"><div class="lbl">${a.web ? 'Permission' : 'Question'}<span class="sp"></span></div><h3>${esc(a.prompt)}</h3>
    ${a.web ? `<div class="askc-b">${a.options.map(([v, l], i) => `<button class="btn ${i === 0 ? 'fill' : i === 1 ? 'line' : 'ghost'}" data-act="ask-pick" data-v="${v}">${l}</button>`).join('')}</div>`
    : `<div class="hl-list"><span class="hl off" data-keep></span>${a.options.map(([v, l, s], i) => `<button class="item" data-act="ask-pick" data-v="${v}"><kbd class="keyn">${i + 1}</kbd><span class="t"><b>${esc(l)}</b><small>${esc(s)}</small></span>${ic('arrow-right')}</button>`).join('')}</div><p class="t-meta">Or write your own answer below.</p>`}</section>`;
}
ACT['ask-pick'] = (el) => pickAsk(chatById(route.p.c), el.dataset.v);
function pickAsk(c, v, own) {
  const t = c.turns.at(-1); if (!t.ask) return; const a = t.ask; t.ask = null; call('chat', 'interactions.answer', { chatId: c.id, answer: own || v });
  if (a.web) { if (v === 'chat') c.web = true; if (v === 'no') { t.a = ['Then I will leave it there. Your library has nothing on this yet; Explore can look for papers about it.']; } else { t.steps.push(['globe', 'Searched the web', 'not in the mockup']); t.a = ['The mockup doesn’t reach the web, so in the app the search card and its pages would be here.']; } }
  else if (v === '2024') { t.steps = [['image', 'Opened «Network tariffs, table for 2024 (scan)»', 'no text']]; t.a = ['I opened the 2024 table, but the scan has no text and I will not guess numbers from a blurry image. Add a readable copy and I will redo the sum. Until then the 2023 table stands [tariff23:1].']; }
  else { t.steps = [['file-text', 'Read «Network tariffs, table for 2023»', 'p. 2'], ['file-text', 'Read «Grid battery costs, 2023 update»', 'p. 2']]; t.a = [`${own ? `Understood: ${own} ` : ''}With the 2023 table: evening 0.142, night 0.051, so the spread is 0.091 per kilowatt-hour [tariff23:1].`, 'One full cycle a day earns about 33 per kilowatt-hour of battery a year, before losses. Against an installed cost of about 480 that alone does not pay it back within its life [battery:2].', 'The operator’s point may matter more than the sum: a battery behind a full cable earns nothing [operator:5].']; }
  runTurn(c, t);
}

/* ---------------------------------------------------------------- start page */
let zoo = null, zooStop = null, zooFor = '', wordTimer = 0;
function scramble(el, text) {
  if (!el || el.dataset.word === text) return; clearInterval(wordTimer); el.dataset.word = text;
  if (calm()) { el.textContent = text; return; }
  let n = 0; const abc = 'abcdefghiklmnoprstuvwxyz'; wordTimer = setInterval(() => { n += .75; el.textContent = [...text].map((ch, i) => (i < n ? ch : abc[Math.floor(Math.random() * abc.length)])).join(''); if (n >= text.length) { el.textContent = text; clearInterval(wordTimer); } }, 38);
}
const home = () => `<div class="view hm" data-k="home"><div class="h8-stage h8-zoo" data-keep></div>
  <div class="hm-center"><h1 class="hm-title">Ask your <span id="hm-word" class="hm-word" data-keep></span></h1>
    <div class="hm-modes" role="radiogroup" aria-label="Answer from">${Object.entries(MODES).map(([id, [, i, l, , sub]]) => `<button role="radio" aria-checked="${focusState.mode === id}" data-act="hm-mode" data-v="${id}" title="${sub}">${ic(i)}${l}</button>`).join('')}</div>
    <div class="hm-cmp">${composer(true)}${perch(5, { size: 12, cell: 4, kind: 'butterfly', cls: 'on-edge' })}</div></div>
  <button class="hm-zoo" data-act="zoo-pop" aria-haspopup="dialog">Animals</button></div>`;
ACT['hm-mode'] = (el) => { focusState.mode = el.dataset.v; if (el.dataset.v !== 'library') focusState.only = []; draw(); after(() => $('#cmp-field')?.focus({ preventScroll: true })); };
document.addEventListener('pointerover', (e) => { const b = e.target.closest?.('.hm-modes button'); const w = $('#hm-word'); if (w) scramble(w, MODES[b ? b.dataset.v : focusState.mode][0]); });
function mountZoo() {
  const hm = $('.hm'); const key = hm && [isDark(), look.animals, look.zoo.join(), look.zooSize, look.zooCount, look.scene, look.motion, look.base].join('|');
  if (!hm) { if (zooStop) { zooStop.abort(); zooStop = zoo = null; zooFor = ''; } return; }
  if (key === zooFor && hm._zoo) return;
  zooStop?.abort(); zooStop = new AbortController(); zooFor = key; hm._zoo = true;
  zoo = ZOO.mount(hm, { on: look.animals && look.zoo.length > 0, species: look.zoo, size: look.zooSize, count: look.zooCount, pond: look.scene === 'pond' && look.animals }, calm(), zooStop.signal);
}
const zooRows = {
  chips: () => `<div class="z9-chips">${ZOO.ORDER.map((k) => `<button class="z9-sp" aria-pressed="${look.zoo.includes(k)}" data-act="zoo-kind" data-v="${k}"><canvas data-keep data-zoo-th="${k}" data-k="th-${k}-${isDark()}"></canvas>${ZOO.SPECIES[k].label}</button>`).join('')}</div>`,
  size: () => seg(ZOO.SIZE_L, look.zooSize, 'zoo-size', 'Animal size'), count: () => seg(ZOO.COUNT_L, look.zooCount, 'zoo-count', 'How many animals'),
  scene: () => seg([['pond', 'Pond'], ['sheet', 'Open sheet']], look.scene, 'zoo-scene', 'Where they live') };
ACT['zoo-pop'] = (el) => openPop(el, () => `<div class="pop-r head"><b>Animals</b>${sw(look.animals, 'zoo-on', 'Animals')}</div><div class="z9${look.animals ? '' : ' off'}">${zooRows.chips()}
  <div class="pop-r"><span>Where they live</span>${zooRows.scene()}</div><div class="pop-r"><span>Size</span>${zooRows.size()}</div><div class="pop-r"><span>How many</span>${zooRows.count()}</div>
  <p class="pop-n">Click an animal and it falls apart into its cells. Hold the cursor still and a butterfly lands; over the water, a koi comes up. Once in a while SKAZ itself flies by.</p></div>`, { key: 'zoo', cls: 'w420', align: 'end', side: 'top', label: 'Animals', role: 'dialog' });
ACT['zoo-on'] = () => setLook({ animals: !look.animals });
ACT['zoo-kind'] = (el) => { const k = el.dataset.v, has = look.zoo.includes(k); if (has && look.zoo.length === 1) { toast('One species has to stay. Turn animals off to hide them all.'); return; } setLook({ zoo: ZOO.ORDER.filter((x) => (x === k ? !has : look.zoo.includes(x))) }); };
ACT['zoo-size'] = (el) => setLook({ zooSize: el.dataset.v }); ACT['zoo-count'] = (el) => setLook({ zooCount: el.dataset.v }); ACT['zoo-scene'] = (el) => setLook({ scene: el.dataset.v });

/* ---------------------------------------------------------------- the page */
const dayGroup = (c) => (c.archived ? 'Archived' : c.days === 0 ? 'Today' : c.days === 1 ? 'Yesterday' : c.days < 7 ? 'This week' : 'Earlier');
const chatRow = (c) => row({ icon: c.archived ? 'archive' : chatIcon(c), text: c.title, right: c.archived ? '' : chatWhen(c), to: `chats?c=${c.id}`, cur: route.s === 'chats' && route.p.c === c.id, data: `data-ctx="chat" data-id="${c.id}" data-k="ch-${c.id}"` });
function chatsMid() {
  if (!allChats) return folderTree() + lbl('Chats', `<button class="ib" aria-label="All chats" title="All chats" data-act="all-chats">${ic('history')}</button>`) + list(CHATS.filter((c) => !c.archived).slice(0, 8).map(chatRow).join(''));
  const q = chatQuery.trim().toLowerCase(), hit = CHATS.filter((c) => !q || (c.title + c.turns.map((t) => t.q).join(' ')).toLowerCase().includes(q));
  const groups = ['Today', 'Yesterday', 'This week', 'Earlier', 'Archived'].map((g) => [g, hit.filter((c) => dayGroup(c) === g)]).filter(([, r]) => r.length);
  return `<div class="mid-h"><button class="ib sm" data-act="all-chats" aria-label="Back">${ic('arrow-left')}</button><label class="sfield">${ic('search')}<input data-in="chatq" value="${esc(chatQuery)}" placeholder="Search chats" aria-label="Search chats"></label></div>
    ${groups.map(([g, r]) => lbl(g) + list(r.map(chatRow).join(''))).join('') || '<div class="foot">No chats match.</div>'}`;
}
INPUT.chatq = (v) => { chatQuery = v; draw(); };
ACT['all-chats'] = () => { allChats = !allChats; chatQuery = ''; $('#mid').scrollTop = 0; draw(); };
CTX.chat = (el, at) => { const c = chatById(el.dataset.id); openPop(at, () => mi('pencil', 'Rename', 'chat-rename', `data-id="${c.id}"`) + mi(c.archived ? 'archive-restore' : 'archive', c.archived ? 'Restore' : 'Archive', 'chat-archive', `data-id="${c.id}"`) + sepLine + miBad('trash-2', 'Delete permanently', 'chat-delete', `data-id="${c.id}"`), { label: 'Chat' }); };
ACT['chat-rename'] = (el) => { const c = chatById(el.dataset.id); UI.pop = null; let v = c.title; INPUT.rename = (x) => { v = x; }; ACT['rename-save'] = () => { if (v.trim()) { c.title = v.trim(); call('chat', 'rename', { chatId: c.id, title: c.title }); } closeDialog(); };
  openDialog('Rename chat', () => `<h3>Rename chat</h3><form data-act="rename-save"><label class="field wide"><input data-in="rename" data-focus value="${esc(c.title)}" aria-label="Title" maxlength="200"></label><div class="dlg-foot"><span class="sp"></span><button type="button" class="btn ghost" data-act="dlg-close">Cancel</button><button class="btn fill">Rename</button></div></form>`, { cls: 'small' }); };
ACT['chat-archive'] = (el) => { const c = chatById(el.dataset.id); UI.pop = null; if (c.state) { toast('Stop the chat first.'); return; } c.archived = !c.archived; if (c.archived) call('chat', 'archive', { chatId: c.id }); else call('chat', 'restore', { chatId: c.id }); if (c.archived) { openTabs = openTabs.filter((x) => x !== c.id); toast('Chat archived', 'info', ['Undo', () => { c.archived = false; draw(); }]); } draw(); };
ACT['chat-delete'] = (el) => { const c = chatById(el.dataset.id); UI.pop = null; confirmBox({ title: 'Delete this chat?', text: `«${esc(c.title)}» and the agent’s copy of it are removed. This can’t be undone.`, action: 'Delete', danger: true, run: () => { call('chat', 'deleteArchived', { chatId: c.id, confirmed: true }); clearInterval(streams.get(c.id)); CHATS.splice(CHATS.indexOf(c), 1); openTabs = openTabs.filter((x) => x !== c.id); if (route.p.c === c.id) go('chats'); else draw(); } }); };
ACT['tab-close'] = (el, e) => { e.stopPropagation(); const id = el.dataset.id, i = openTabs.indexOf(id); openTabs.splice(i, 1); if (route.p.c === id) go('chats', openTabs.length ? { c: openTabs[Math.min(i, openTabs.length - 1)] } : {}); else draw(); };
ACT['chat-more'] = (el) => { const id = route.p.c, c = chatById(id); openPop(el, () => mi('search', 'Find in chat', 'ch-find', '', '<kbd>⌘F</kbd>') + mi('share', 'Export', 'chat-export') + mi('pencil', 'Rename', 'chat-rename', `data-id="${id}"`) + sepLine + mi(c.archived ? 'archive-restore' : 'archive', c.archived ? 'Restore chat' : 'Archive chat', 'chat-archive', `data-id="${id}"`) + miBad('trash-2', 'Delete permanently', 'chat-delete', `data-id="${id}"`), { key: 'chat', align: 'end', label: 'Chat' }); };
ACT['chat-export'] = () => { const c = chatById(route.p.c); UI.pop = null; let format = 'md'; ACT['exp-f'] = (el) => { format = el.dataset.v; draw(); }; ACT['exp-go'] = () => { call('chat', 'export', { chatId: c.id, format }); const text = `# ${c.title}\n\n` + c.turns.map((t) => `**${t.q}**\n\n${plainOf(t)}`).join('\n\n'); const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' })); a.download = `${c.title}.${format}`; a.click(); closeDialog(); toast('Chat exported', 'ok'); };
  openDialog('Export chat', () => `<h3>Export chat</h3><p>${plural(c.turns.length, 'answer', 'answers')}, with sources as text.</p><div class="pop-r"><span>Format</span>${seg([['md', 'Markdown'], ['txt', 'Plain text']], format, 'exp-f', 'Format')}</div><div class="dlg-foot"><span class="sp"></span><button class="btn ghost" data-act="dlg-close">Cancel</button><button class="btn fill" data-act="exp-go" data-focus>Export</button></div>`, { cls: 'small' }); };
ACT['ch-find'] = () => { UI.pop = null; find = find ? null : { q: '', i: 0 }; draw(); after(() => $('[data-in="chfind"]')?.focus()); };
INPUT.chfind = (v) => { find = { q: v, i: 0 }; markFind(); };
function markFind(step = 0) {
  if (!CSS.highlights) return; CSS.highlights.clear(); if (!find?.q.trim()) { $('.findn') && ($('.findn').textContent = ''); return; }
  const q = find.q.toLowerCase(), ranges = [], w = document.createTreeWalker($('.thread'), NodeFilter.SHOW_TEXT);
  for (let n = w.nextNode(); n; n = w.nextNode()) for (let i = n.nodeValue.toLowerCase().indexOf(q); i >= 0; i = n.nodeValue.toLowerCase().indexOf(q, i + q.length)) { const r = new Range(); r.setStart(n, i); r.setEnd(n, i + q.length); ranges.push(r); }
  find.i = ranges.length ? (find.i + step + ranges.length) % ranges.length : 0; $('.findn').textContent = ranges.length ? `${find.i + 1} of ${ranges.length}` : 'None';
  CSS.highlights.set('find', new Highlight(...ranges)); if (ranges.length) { CSS.highlights.set('find-now', new Highlight(ranges[find.i])); const y = ranges[find.i].getBoundingClientRect().top, t = $('.thread'); t.scrollBy({ top: y - t.getBoundingClientRect().top - t.clientHeight * .4, behavior: 'smooth' }); }
}
ACT['find-step'] = (el) => markFind(+el.dataset.v);
ACT['go-turn'] = (el) => $$('.turn')[+el.dataset.i]?.scrollIntoView({ behavior: 'smooth', block: 'start' });

PAGES.chats = {
  enter: (p) => { find = null; if (CSS.highlights) CSS.highlights.clear(); const c = chatById(p.c); if (c && !openTabs.includes(c.id)) openTabs.push(c.id); if (c?.turns.at(-1)?.live && c.turns.at(-1).shown === undefined) runTurn(c, c.turns.at(-1)); },
  top: (p) => `<div class="tabs-t" role="tablist" aria-label="Open chats">${openTabs.map(chatById).filter(Boolean).map((c) => `<span class="tab" role="tab" data-k="tab-${c.id}" aria-selected="${c.id === p.c}" data-go="chats?c=${c.id}" title="${esc(c.title)}">${c.state === 'answering' && c.id !== p.c ? spin() : c.state === 'waiting' ? '<i class="w"></i>' : ''}<span>${esc(c.title)}</span><button class="tab-x" data-act="tab-close" data-id="${c.id}" aria-label="Close">${ic('x')}</button></span>`).join('')}</div>`,
  mid: chatsMid,
  view: (p) => {
    const c = chatById(p.c); if (!c) return home();
    return `<div class="view ch" data-k="chat-${c.id}">
      <div class="ch-head">${c.web ? `<button class="webchip" data-act="web-off" title="Web search is allowed in this chat. Click to take it back.">${ic('globe')}Web</button>` : ''}${find ? `<label class="field find">${ic('search')}<input data-in="chfind" placeholder="Find in this chat" aria-label="Find in this chat"><span class="findn t-meta tnum" data-keep></span></label><button class="ib sm up" data-act="find-step" data-v="-1" aria-label="Previous">${ic('chevron-down')}</button><button class="ib sm" data-act="find-step" data-v="1" aria-label="Next">${ic('chevron-down')}</button><button class="ib sm" data-act="ch-find" aria-label="Close">${ic('x')}</button>` : ''}
        <button class="ib" data-act="chat-more" title="More" aria-label="More" aria-haspopup="menu">${ic('ellipsis')}</button></div>
      <div class="thread" data-scroll><div class="col">${c.turns.map((t, i) => turnHTML(c, t, i)).join('')}</div></div>
      ${c.turns.length > 1 ? `<nav class="ch-rail" aria-label="Answers">${c.turns.map((t, i) => `<button data-act="go-turn" data-i="${i}" title="${esc(clip(t.q, 70))}" aria-label="Answer ${i + 1}"></button>`).join('')}</nav>` : ''}
      <div class="dock">${c.archived ? `<div class="arch">${ic('archive')}<span><b>This chat is archived</b><small>It stays in search. Restore it to keep asking.</small></span><button class="btn fill sm" data-act="chat-archive" data-id="${c.id}">Restore</button></div>` : composer(false)}</div></div>`;
  },
  after: (p, fresh) => { mountZoo(); const w = $('#hm-word'); if (w) scramble(w, MODES[focusState.mode][0]); if (fresh && p.c && !UI.scroll['chat-' + p.c]) { const t = $('.thread'); if (t) t.scrollTop = t.scrollHeight; } },
  key: (e) => {
    const c = chatById(route.p.c), f = document.activeElement?.id === 'cmp-field';
    if (f && e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); const t = c?.turns.at(-1), d = draftOf(chatKey()); if (t?.ask && !t.ask.web && d.text.trim()) { const own = d.text.trim(); drafts[c.id] = { text: '', refs: [] }; $('#cmp-field').value = ''; pickAsk(c, '2023', own); } else ACT['cmp-go'](); return; }
    if (e.key === 'Enter' && document.activeElement?.dataset?.in === 'chfind') { markFind(e.shiftKey ? -1 : 1); return; }
    if (e.key === 'Escape') { if (find) ACT['ch-find'](); else if (c?.state === 'answering') stopTurn(c); return; }
    const a = c?.turns.at(-1)?.ask; if (a && !typing() && a.options[+e.key - 1]) pickAsk(c, a.options[+e.key - 1][0]);
  },
};
ACT['web-off'] = () => { call('DELETE', `/kb/chats/${route.p.c}/web-search`); chatById(route.p.c).web = false; toast('Web search is off in this chat again'); draw(); };
