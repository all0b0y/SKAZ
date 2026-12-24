/* Second half of the new Explore, plus what the ordinary chat gets from it: the name with the character, context and compaction, commands,
   the visible search plan, explaining blocks, coming back, watching and sorting. Numbers of the context and of the searches are examples. */

/* ---------------------------------------------------------------- the name: «Explore» in SKAZ's cells, and the character instead of the word «agent» */
const XGLYPH = { E: ['#####', '#....', '#....', '####.', '#....', '#....', '#####'], X: ['#...#', '#...#', '.#.#.', '..#..', '.#.#.', '#...#', '#...#'], P: ['####.', '#...#', '#...#', '####.', '#....', '#....', '#....'],
  L: ['#....', '#....', '#....', '#....', '#....', '#....', '#####'], O: ['.###.', '#...#', '#...#', '#...#', '#...#', '#...#', '.###.'], R: ['####.', '#...#', '#...#', '####.', '#.#..', '#..#.', '#...#'] };
const XWORD = (() => {
  let out = '', k = 60;
  [...'EXPLORE'].forEach((ch, i) => XGLYPH[ch].forEach((line, y) => [...line].forEach((c, x) => { if (c === '#') out += `<rect x="${(i * 6 + x) * 4}" y="${y * 4}" width="3.3" height="3.3" rx=".7" style="--c:${i * 6 + x};--o:${(.72 + rand(++k) * .28).toFixed(2)}" data-n="${k}"/>`; })));
  return `<svg class="xwm" data-keep data-k="xwm" viewBox="0 0 163.3 27.3" aria-hidden="true">${out}</svg>`;
})();
const named2 = (html) => html.replace(/^<span class="crumb">.*?(?:<b>Explore<\/b>|<button class="up" data-go="explore">Explore<\/button>)/, () => {
  const inside = !!route.p.t && !!tById(route.p.t);
  return `<span class="crumb xname" data-mood="${moodOf('nav')}"><button class="xw" ${inside ? 'data-go="explore"' : 'data-act="x-word"'} aria-label="Explore" title="${inside ? 'Back to Explore' : 'Explore'}">${XWORD}</button>${face('nav', 26, 'name', '', 'data-live')}`;
});
/** The same trick as the SKAZ wordmark: pressed, it falls apart into cells and gathers again. */
ACT['x-word'] = (el) => {
  const svg = $('svg', el); if (calm() || svg.classList.contains('scatter')) return; svg.classList.add('scatter');
  $$('rect', svg).forEach((r) => { const a = rand(+r.dataset.n + 7) * Math.PI * 2, d = 18 + rand(+r.dataset.n + 3) * 34; r.style.translate = `${(Math.cos(a) * d).toFixed(1)}px ${(Math.sin(a) * d - 8).toFixed(1)}px`; r.style.opacity = '0'; });
  setTimeout(() => { svg.classList.remove('scatter'); $$('rect', svg).forEach((r) => { r.style.translate = ''; r.style.opacity = ''; }); }, 560);
};
SCOUNT.explore = () => (fresh() ? `<span class="due">${fresh()}</span>` : '');
/** In the side panel, open or folded, the character is the icon of Explore, in place of the compass. */
const COMPASS = ic('compass'), morphWas = morph;
morph = function (el, html) { // eslint-disable-line no-func-assign
  if (el.id === 'nav') html = html.replace(COMPASS, face('nav', 24, 'nav', '', 'data-live'));
  else if (el.id === 'rail') html = html.replace(COMPASS, face('nav', 28, 'rail', '', 'data-live')).replace(COMPASS, face('nav', 20, 'tip', '', 'data-live'));
  return morphWas(el, html);
};
/** The agent moved the user to a topic, so the page opens through SKAZ's cells, starting from the character. */
function reveal(t) {
  if (calm()) return;
  const host = $('#sheet'), r = host.getBoundingClientRect(), S = 14, W = Math.ceil(r.width / S), H = Math.ceil(r.height / S), cv = document.createElement('canvas'), g = cv.getContext('2d'), t0 = performance.now();
  cv.width = W; cv.height = H; cv.className = 'xpix'; Object.assign(cv.style, { left: r.left + 'px', top: r.top + 'px', width: W * S + 'px', height: H * S + 'px', clipPath: `inset(0 ${W * S - r.width}px ${H * S - r.height}px 0 round ${getComputedStyle(host).borderTopLeftRadius})` });
  const bg = getComputedStyle(root).getPropertyValue('--bg').trim(), tint = FACES.tint(t.face.colour), far = Math.hypot(W, H), th = [];
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) th.push(Math.hypot(x - W * .22, y - H * .86) / far * .74 + rand(x * 7 + y * 131 + 3) * .2);
  const step = (now) => { const p = (now - t0) / 640; if (p >= 1.05) { cv.remove(); return; } g.clearRect(0, 0, W, H); th.forEach((v, i) => { if (p < v) { g.fillStyle = v - p < .035 ? tint : bg; g.fillRect(i % W, Math.floor(i / W), 1, 1); } }); requestAnimationFrame(step); };
  document.body.append(cv); step(t0);
}

/* ---------------------------------------------------------------- context: one meter and one way of compacting for every conversation */
const PACK = {}, LIMIT = 80, SYS = 9;
const isTalk = (key) => key !== 'main' && !tById(key);           // an ordinary chat
const ck = (c) => (c === AG ? 'main' : c.id);
const talkOf = (key) => (key === 'main' ? AG : tById(key) || chatById(key));
const CTXN = { main: [16, 7], mem: [44, 17], har: [21, 12], cht: [13, 9], carbon: [31, 17], 'storage-c': [38, 18], 'heat-c': [9, 6], 'stern-c': [12, 21], 'ets2-c': [8, 5] };
const CX = {};
const cx = (key) => (CX[key] ??= { chat: (CTXN[key] || [3, 2])[0], mat: (CTXN[key] || [3, 2])[1] });
const used = (key) => Math.min(99, Math.round(SYS + cx(key).chat + cx(key).mat));
const answering = (key) => { const c = talkOf(key); return !c ? false : isTalk(key) ? !!c.state : !!c.busy || c.turns.some((i) => i.k === 'say' && !i.done); };
/** An answer takes up room. At the limit the conversation is compacted by itself, but never in the middle of an answer. */
function fill(key, n) { const x = cx(key); x.chat += n * .65; x.mat += n * .35; if (used(key) >= LIMIT) packSoon(key, true); }
function packSoon(key, auto) {
  const x = cx(key); if (x.wait || PACK[key]) return; x.wait = true;
  const look1 = () => { if (!talkOf(key)) return; if (answering(key)) { setTimeout(look1, 200); return; } x.wait = false; pack(key, auto); };
  setTimeout(look1, 350);
}
const plainX = (s) => s.replace(/\[\[(\w+)\]\]/g, (_, id) => PAPERS[id].s).replace(/\s?\[[\w-]+:\d+\]/g, '').replace(/\*\*/g, '').replace(/(^|\n)[~=-]\s?/g, '$1').trim();
const line1 = (s) => clip((plainX(s).split('\n')[0].match(/^.+?[.!?](?=\s|$)/) || [plainX(s)])[0], 130);
function keptOf(key) {
  const c = talkOf(key), rows = isTalk(key) ? c.turns.filter((t) => t.a?.length).map((t) => [t.q, line1(t.a[0])]) : c.turns.flatMap((it, i) => { const a = it.k === 'you' && c.turns.slice(i + 1).find((y) => y.k === 'say'); return a ? [[it.t, line1(a.t)]] : []; });
  return rows.slice(-4);
}
/** A topic first writes its conclusions to the dossier, so nothing it worked out depends on the compacted text. */
function toDossier(t) {
  const from = t.turns.findLastIndex((x) => x.k === 'pack' && !x.p.live), d = t.dossier, rows = [];
  for (const it of t.turns.slice(from + 1)) if (it.k === 'say' && it.t.includes('~')) { const text = plainX(it.t.split('~').pop()), ids = [...new Set([...it.t.matchAll(/\[\[(\w+)\]\]/g)].map((m) => m[1]))]; if (!d.found.some((r) => r[0] === text) && !rows.some((r) => r[0] === text)) rows.push([text, ids]); }
  d.found.push(...rows.slice(-3)); if (rows.length) d.when = 'Updated just now'; return rows.slice(-3).length;
}
function pack(key, auto) {
  const c = talkOf(key), t = tById(key), p = { id: uid('pk'), live: true, auto, from: used(key), step: t ? 'dossier' : 'pack' };
  if (!c?.turns.length || PACK[key]) return; PACK[key] = p;
  if (isTalk(key)) { (c.turns.at(-1).packs ??= []).push(p); draw(); if (route.p.c === key) after(() => { const s = $('.thread'); s?.scrollTo({ top: s.scrollHeight, behavior: calm() ? 'auto' : 'smooth' }); }); } else push(c, { k: 'pack', p });
  const wait = calm() ? 250 : 1700;
  if (t) setTimeout(() => { p.saved = toDossier(t); p.step = 'pack'; draw(); }, wait);
  setTimeout(() => {
    p.keep = keptOf(key); Object.assign(cx(key), { chat: 7, mat: 5 }); p.to = used(key); p.live = false; delete PACK[key]; draw(); if (!isTalk(key)) stick(c);
    if (isTalk(key) && c.queue?.length) ask(c, c.queue.shift(), []);
  }, wait * (t ? 2 : 1.4));
}
const cells = (() => { let o = ''; for (let i = 0; i < 28; i++) o += `<i style="--x:${(rand(i + 5) - .5) * 92}px;--y:${(rand(i + 44) - .5) * 20}px;--w:${(rand(i + 90) * .5).toFixed(2)}s"></i>`; return `<span class="pk-c" aria-hidden="true">${o}</span>`; })();
const PKOPEN = new Set();
function packHTML(p, key) {
  const t = tById(key), open = PKOPEN.has(p.id);
  if (p.live) return `<div class="xpk live" data-k="${p.id}" role="status"><span class="pk-h">${cells}<span>${p.step === 'dossier' ? 'Saving conclusions to the dossier…' : 'Compacting earlier messages…'}</span></span></div>`;
  return `<div class="xpk" data-k="${p.id}"><button class="pk-h" data-act="x-packed" data-id="${p.id}" aria-expanded="${open}">${cells}<span>${p.auto ? 'Compacted by itself' : 'Compacted'} · ${p.from}% → ${p.to}%</span>${ic('chevron-down', 'cv2')}</button>
    ${open ? `<div class="pk-b"><p>The agent now reads a short summary instead of everything above. Your messages stay on this page.</p>${t ? `<p class="pk-d">${ic('book-open')}<span>${p.saved ? `${plural(p.saved, 'conclusion was', 'conclusions were')} saved to the dossier first` : 'The dossier already had the conclusions'}</span><button class="lnk" data-act="x-dossier" data-t="${t.id}">Open dossier</button></p>` : ''}
      <div class="lbl">What it keeps<span class="sp"></span></div><ul>${p.keep.map(([q, a]) => `<li><b>${esc(clip(q, 90))}</b>${esc(a)}</li>`).join('')}</ul></div>` : ''}</div>`;
}
ACT['x-packed'] = (el) => { const k = el.dataset.id; PKOPEN.has(k) ? PKOPEN.delete(k) : PKOPEN.add(k); draw(); };
const cxParts = (key) => [['chat', 'This conversation', cx(key).chat], ['mat', isTalk(key) ? 'Materials and wiki' : 'Papers and dossier', cx(key).mat], ['sys', 'Tools and rules', SYS]];
const cxBar = (key) => `<span class="cx2-t">${cxParts(key).map(([k, , v]) => `<i data-k2="${k}" style="width:${v.toFixed(1)}%"></i>`).join('')}</span><em style="left:${LIMIT}%"></em>`;
const ctxEdge = (key) => `<button class="cx2" data-k="cx2" data-act="cx-pop" data-key="${key}" aria-haspopup="dialog" aria-label="Context, ${used(key)}% used" title="Context: ${used(key)}% used. Compacts itself at ${LIMIT}%"${PACK[key] ? ' data-pack' : ''}>${cxBar(key)}</button>`;
function openCtx(key, anchor) {
  openPop(anchor, () => `<div class="pop-h"><b>Context</b><small>${used(key)}% of what the agent can hold at once</small></div><div class="cx2 big"${PACK[key] ? ' data-pack' : ''}>${cxBar(key)}</div>
    <ul class="cx2-l">${cxParts(key).map(([k, l, v]) => `<li><i data-k2="${k}"></i>${l}<span>${Math.round(v)}%</span></li>`).join('')}<li><i data-k2="free"></i>Free<span>${100 - used(key)}%</span></li></ul>
    <p class="pop-n">At ${LIMIT}% it compacts itself, between answers. ${tById(key) ? 'The dossier is updated first. ' : ''}The messages stay on the page.</p><button class="btn line wide" data-act="cx-now" data-key="${key}"${PACK[key] ? ' disabled' : ''}>${ic('shrink')}${PACK[key] ? 'Compacting…' : 'Compact now'}</button>`, { key: 'ctx', cls: 'w340', side: 'top', label: 'Context', role: 'dialog' });
}
ACT['cx-pop'] = (el) => openCtx(el.dataset.key, el);
ACT['cx-now'] = (el) => { closePop(); runCmd('compact', el.dataset.key); };

/* the ordinary chat: the same meter, the same line in the conversation, the same commands. r057's own code is wrapped, not changed */
const composer1 = composer, turnHTML1 = turnHTML, finishTurn1 = finishTurn, sendMessage1 = sendMessage, hintPop1 = hintPop;
composer = function (home) { // eslint-disable-line no-func-assign
  const key = chatKey(), html = composer1(home).replace('/ for tools', '/ for commands and tools'); if (home || !chatById(key)) return html;
  return html.replace('data-k="cmp">', `data-k="cmp">${ctxEdge(key)}`).replace('after this answer', PACK[key] ? 'after compacting' : 'after this answer');
};
turnHTML = function (c, t, i) { return turnHTML1(c, t, i) + (t.packs || []).map((p) => packHTML(p, c.id)).join(''); }; // eslint-disable-line no-func-assign
finishTurn = function (c, t) { // eslint-disable-line no-func-assign
  const q = c.queue; cx(c.id).chat += 4; cx(c.id).mat += 3;
  if (used(c.id) < LIMIT) { finishTurn1(c, t); return; }
  c.queue = null; finishTurn1(c, t); c.queue = q; pack(c.id, true);     // a message in the queue waits until there is room for it
};
sendMessage = function (text, refs = []) { // eslint-disable-line no-func-assign
  const key = chatKey(), c = chatById(key); if (text.startsWith('/') && slashText(key, text)) return;
  if (c && PACK[key]) { (c.queue ??= []).push(text); draw(); return; }
  sendMessage1(text, refs);
};
hintPop = function (sign, q, el) { if (sign === '/') cmdPop(q, el, chatById(chatKey()) || null); else hintPop1(sign, q, el); }; // eslint-disable-line no-func-assign

/* ---------------------------------------------------------------- commands: short forms of what can also be said in words */
const CMDS = [['compact', 'shrink', 'Free up the context', 'aetc'], ['context', 'gauge', 'See what takes up room', 'aetc'], ['new', 'square-pen', 'Start with a clean window', 'aec'],
  ['find', 'search', 'Look for papers', 'ae t'], ['watch', 'bell-ring', 'Tell me about new papers', 'ae t'], ['dossier', 'book-open', 'What the topic knows', 'ae t'], ['sort', 'list-checks', 'Go through waiting papers', 't']];
const kindOf = (key) => (key === 'main' ? 'e' : tById(key) ? 't' : 'c');
function cmdPop(q, el, c) {
  const key = c ? ck(c) : 'new', chat = !c || isTalk(key), w = q.toLowerCase(), cmds = CMDS.filter((x) => x[3].includes(kindOf(key)) && x[0].startsWith(w)).map((x) => ({ cmd: x[0], icon: x[1], title: '/' + x[0], sub: x[2] }));
  const tools = chat ? TOOLS.filter((t) => t[4] && t[1].toLowerCase().includes(w)).map((t) => ({ title: t[1], sub: t[0] === 'mcp' ? 'Connection' : 'Skill', icon: t[0] === 'mcp' ? 'plug' : 'wand-sparkles' })) : [], items = [...cmds, ...tools], popKey = chat ? 'hint' : 'cmd';
  if (!items.length) { if (isPop(popKey)) UI.pop = null; return; }
  let i = 0; const put = (v) => { if (chat) draftOf(chatKey()).text = v; else c.draft = v; el.value = v; };
  const take = (n) => { const x = items[n]; UI.pop = null; if (x.cmd && !(x.cmd === 'find' && key === 'main')) { put(''); runCmd(x.cmd, key); } else put(x.cmd ? '/find ' : `/${x.title} `); draw(); after(() => { if (el.isConnected && !UI.pop) { el.focus({ preventScroll: true }); el.setSelectionRange(el.value.length, el.value.length); } }); };
  ACT['cmd-take'] = (b) => take(+b.dataset.i);
  const line = (x, n) => mi(x.icon, x.title, 'cmd-take', `data-i="${n}"`, `<span class="n">${esc(x.sub)}</span>`).replace('class="mi"', `class="mi${n === i ? ' on' : ''}"`);
  UI.pop = { key: popKey, rect: el.closest('.cmp').getBoundingClientRect(), side: 'top', cls: 'w400', role: 'listbox', label: 'Commands', html: () => (cmds.length ? `<div class="pop-l">Commands</div>${items.map((x, n) => (x.cmd ? line(x, n) : '')).join('')}` : '') + (tools.length ? `<div class="pop-l">Tools</div>${items.map((x, n) => (x.cmd ? '' : line(x, n))).join('')}` : ''),
    keys: (e) => { if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { i = (i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length; draw(); return true; } if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') { take(i); return true; } return false; } };
}
function slashText(key, text) { const m = text.match(/^\/(\w+)\s*([^]*)$/), x = m && CMDS.find((y) => y[0] === m[1].toLowerCase() && y[3].includes(kindOf(key))); if (!x) return false; runCmd(x[0], key, m[2].trim()); return true; }
function runCmd(id, key, arg = '') {
  const c = talkOf(key), t = tById(key), which = (then, text) => { const hit = arg && named(arg)[0]; if (hit) then === 'watch' ? startWatch(hit, arg, AG) : ACT['x-dossier']({ dataset: { t: hit.id } }); else chooseTopic(openTopics().slice(0, 3), text, then); };
  if (id === 'compact') { if (!c?.turns.length) toast('Nothing to compact yet'); else if (c.state === 'waiting') toast('Answer the question first'); else if (answering(key)) { toast('Will compact after this answer'); packSoon(key, false); } else pack(key, false); }
  else if (id === 'context') { if (!c || !$('.dock .cx2')) toast('The context is empty: the conversation has not started'); else openCtx(key, $('.dock .cx2')); }
  else if (id === 'new') { if (key === 'main') ACT['x-clean'](); else go('chats'); }
  else if (id === 'find') { if (t) { push(t, { k: 'you', t: `/find ${arg}`.trim() }); nextPortion(t, false); } else if (arg) { push(AG, { k: 'you', t: `/find ${arg}` }); mainReply(AG, `Найди ${arg}`); } else toast('Write what to look for after /find'); }
  else if (id === 'watch') { if (t) startWatch(t, arg, t); else which('watch', 'За какой темой следить?'); }
  else if (id === 'dossier') { if (t) ACT['x-dossier']({ dataset: { t: t.id } }); else which('dossier', 'Чьё досье открыть?'); }
  else if (id === 'sort') openSort(t);
}

/* ---------------------------------------------------------------- the plan of a search: written by the program as it goes, not by the model */
const STEPS = ['Choosing search words', 'Asking OpenAlex and arXiv', 'Keeping what is on topic', 'Comparing with your wiki and topics'], SUB = 6, FACTS = {}, LOGOPEN = {};
const factsOf = (t, sid) => (FACTS[sid] ??= { nums: [...(t.papers.length ? [58, 21, 15] : [112, 34, 15]), (t.next[0] || []).length], ...(LOGS[t.log || t.id] || LOGS.any) });
const stepNote = (f, i, k) => [() => f.words.slice(0, Math.ceil(k * f.words.length)).map((w) => `<span class="rw">${esc(w)}</span>`).join(''), () => `found ${Math.round(f.nums[0] * k)}`, () => `${Math.round(f.nums[1] * k)} of ${f.nums[0]} on topic`, () => `${Math.round(f.nums[2] * k)} of ${f.nums[2]}`][i]();
function runHTML(t, it, c) {
  const s = t.search?.id === it.sid ? t.search : null, f = factsOf(t, it.sid), at = s ? s.at : it.off ? f.at ?? 0 : STEPS.length, k = s ? (s.sub + 1) / SUB : 1, notes = (s ? s.notes : it.notes) || [], open = LOGOPEN[it.id] ?? (!!s && c !== AG);
  const now = s ? `${STEPS[at]}${at ? ` · ${stepNote(f, at, k)}` : '…'}` : it.off ? 'Stopped. Nothing was added to the topic' : `Found ${f.nums[0]} · on topic ${f.nums[1]} · compared ${f.nums[2]} · showing ${f.nums[3]}`;
  return `<section class="runc" data-k="run-${it.id}"${s ? ' data-live' : ''}><div class="runc-h">${face(t.id, 40, 'run')}<div class="runc-b"><b>${esc(t.title)}</b><span class="t-meta tnum">${now}</span></div>
      ${s ? `<button class="btn ghost sm" data-act="x-stop" data-t="${t.id}">Stop</button>` : ''}${c === AG ? `<button class="btn line sm" data-go="explore?t=${t.id}">Open topic</button>` : ''}<button class="ib sm" data-act="x-log" data-id="${it.id}" data-v="${open ? '' : 1}" aria-expanded="${open}" aria-label="Steps of the search" title="Steps of the search">${ic('chevron-down', 'cv2')}</button></div>
    ${open ? `<ol class="runs">${STEPS.map((l, i) => `<li data-s="${i < at ? 'done' : i === at && s ? 'now' : 'next'}">${i < at ? ic('check') : i === at && s ? spin() : ic('circle-dashed')}<span class="t">${l}</span><small class="tnum">${i < at ? stepNote(f, i, 1) : i === at && s ? stepNote(f, i, k) : ''}</small>${i === 3 && at > 3 ? f.cut.map((x) => `<span class="cut">${ic('git-compare-arrows')}${esc(x)}</span>`).join('') : ''}</li>`).join('')}</ol>
      ${notes.length ? `<div class="runn">${notes.map((x) => `<span>${ic('pencil')}Your note: ${esc(x)}</span>`).join('')}</div>` : s ? '<p class="runt">You can correct it while it works, for example «обзоры не бери».</p>' : ''}` : `<span class="runc-p" aria-hidden="true">${STEPS.map((_, i) => `<i class="${i < at ? 'on' : i === at && s ? 'now' : ''}"></i>`).join('')}</span>`}</section>`;
}
ACT['x-log'] = (el) => { LOGOPEN[el.dataset.id] = !!el.dataset.v; draw(); };
/** A remark while a search is running changes that search instead of starting a new one. */
function steer(c, q) {
  const t = c === AG ? THEMES.find((x) => x.search && (!named(q).length || named(q).includes(x))) : c.search ? c : null;
  if (!t || !/(не бери|не надо|без\s|кроме|исключ|только|новее|старше|после 20\d\d|сузь|расширь|ещё посмотри|обрати внимание)/i.test(q)) return false;
  t.search.notes.push(clip(q, 80)); later(c, 600, () => say(c, 'Учёл. Поиск не начинаю заново: правило действует с этого шага, запись видна в карточке поиска.\n\nВ макете сами статьи от этого не меняются.')); return true;
}

/* ---------------------------------------------------------------- blocks that explain better than a paragraph, the same kind as in chats */
const TRAITS = { memgpt: ['Модель сама, по ходу разговора', 'Страницы текста на двух уровнях', 'Уходит в медленную память'], gen: ['Никто: записывается всё', 'Дневник обычным языком', 'Остаётся, из него делают выводы'], mem0: ['Отдельный шаг после реплики', 'Короткие факты', 'Факты объединяют'],
  bank: ['Время и важность записи', 'Записи разговоров', 'Слабеет и забывается'], amem: ['Модель, когда связывает карточки', 'Карточки со связями', 'Новая карточка обновляет старую'] };
const VERDICT = { 'gen|memgpt': 'Для досье ближе MemGPT: старое уходит в сторону, а не копится рядом с новым.' };
const TROWS = ['Кто решает, что хранить', 'Что хранится', 'Что со старым'];
const LINES = ['Привет, я Аня', 'Диплом о памяти агентов', 'Срок до марта', 'Граф пока не нужен', 'Нашли MemGPT', 'Сравнили с Mem0', 'Начнём с досье', 'Что проверить первым?'];
function blockBody(b, id) {
  if (b.t === 'compare') return `<div class="xb-s"><table class="xb-t"><thead><tr><th></th>${b.ids.map((x) => `<th>${paperChip(x)}</th>`).join('')}</tr></thead><tbody>${TROWS.map((r, i) => `<tr><th>${r}</th>${b.ids.map((x) => `<td>${TRAITS[x][i]}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
  if (b.t === 'bars') return `<div class="xb-b">${[['Токены на ответ', 'меньше 10 %', 10], ['Задержка p95', '9 %', 9]].map(([l, v, w]) => `<div><b>${l}</b><span class="xb-r"><i style="width:100%"></i><small>Весь разговор · 100 %</small></span><span class="xb-r own"><i style="width:${w}%"></i><small>Mem0 · ${v}</small></span></div>`).join('')}</div>`;
  const near = LINES.map((_, i) => i >= LINES.length - b.n || i === b.pull), tile = (i) => `<button class="xb-m" data-act="lv-pull" data-id="${id}" data-i="${i}"${near[i] ? ' disabled' : ''}>${LINES[i]}</button>`;
  return `<div class="xb-l"><label><span>Размер окна<b class="tnum">${plural(b.n, 'реплика', 'реплик').replace(/^([234]) реплик/, '$1 реплики')}</b></span><input type="range" min="2" max="7" value="${b.n}" data-in="lv" data-id="${id}" aria-label="Размер окна"></label>
    <div><small>Под рукой, модель это видит</small><p>${LINES.map((_, i) => (near[i] ? tile(i) : '')).join('')}</p></div><div class="far"><small>Дальняя память. Нажмите, и модель вернёт запись</small><p>${LINES.map((_, i) => (near[i] ? '' : tile(i))).join('')}</p></div></div>`;
}
const BNAME = { compare: 'Сравнение', bars: 'Mem0 против полного разговора', levels: 'Два уровня памяти' }, BFROM = { compare: 'Пересказ по аннотациям статей', bars: 'Числа из аннотации Mem0', levels: 'Пример: реплики придуманы' };
const itemById = (id) => [AG, ...THEMES].flatMap((c) => c.turns).find((x) => x.id === id), blockOf = (id) => itemById(id)?.block || THEMES.flatMap((t) => t.dossier.blocks || []).find((b) => b.id === id);
const blockHTML = (it) => { const t = route.p.t && tById(route.p.t); return `<section class="xblk" data-k="b-${it.id}"><div class="lbl">${BNAME[it.block.t]}<span class="sp"></span></div>${blockBody(it.block, it.id)}<div class="xb-f"><small>${BFROM[it.block.t]}</small><span class="sp"></span>${t ? (it.block.kept ? `<span class="t-meta okd">${ic('check')}In the dossier</span>` : `<button class="btn ghost sm" data-act="x-keep" data-id="${it.id}">Keep in dossier</button>`) : ''}</div></section>`; };
INPUT.lv = (v, el) => { const b = blockOf(el.dataset.id); b.n = +v; if (b.pull >= LINES.length - b.n) b.pull = undefined; draw(); };
ACT['lv-pull'] = (el) => { blockOf(el.dataset.id).pull = +el.dataset.i; draw(); };
ACT['x-keep'] = (el) => { const t = convOf(), it = itemById(el.dataset.id); it.block.kept = true; (t.dossier.blocks ??= []).push({ ...it.block, id: uid('b') }); t.dossier.when = 'Updated just now'; toast('Kept in the dossier', 'ok', ['Open', () => { PANE[t.id] = { kind: 'dossier' }; draw(); }]); draw(); };

/* ---------------------------------------------------------------- coming back: the last topic the user talked about, not the last one a search touched */
const TALKS = [];
const inLine = (days) => ago(dateOf(days)).replace(/^[A-Z][a-z]+day$|^[A-Z]\w+$/, (s) => s.toLowerCase()).replace(/^(?=[A-Z])/, 'on ');
const spoke = (t) => (t.talk < 1 ? 'just now' : inLine(t.talk));
function whereStopped() {
  const ts = openTopics().sort((a, b) => a.talk - b.talk), last = TALKS.slice(-4), two = [...new Set(last)].map(tById).filter((t) => t && !t.archived);
  if (!ts.length) { say(AG, 'Тем пока нет. Скажите, что поискать, и появится первая.'); return; }
  if (last.length > 3 && two.length === 2 && last.filter((x, i) => i && x !== last[i - 1]).length > 1) { chooseTopic(two, 'Сегодня вы переходили между двумя темами. К какой вернуться?', 'recap'); return; }
  if (ts[0].talk > 14) { chooseTopic(ts.slice(0, 3), 'Вас давно не было. К какой теме вернуться?', 'recap'); return; }
  recap(ts[0], { lead: 'Мы остановились на теме ', others: ts.slice(1, 3).map((t) => t.id) });
}
function othersHTML(it) {
  const ts = it.others.map(tById).filter(Boolean), news = openTopics().filter((t) => freshOf(t) && !it.topics.includes(t.id));
  return ts.length ? `<div class="oth"><div class="lbl">Or go on with another one<span class="sp"></span></div>${list(ts.map((t) => `<button class="item" data-k="o-${t.id}" data-act="x-discuss" data-t="${t.id}">${face(t.id, 30, 'oth')}<span class="t"><b>${esc(t.title)}</b><small>You talked ${spoke(t)} · ${esc(t.dossier.open[0])}</small></span>${ic('arrow-right')}</button>`).join(''))}${news.length ? `<p class="t-meta">New papers also came to ${news.map((t) => `<button class="lnk" data-go="explore?t=${t.id}">${esc(t.title)}</button>`).join(', ')}</p>` : ''}</div>` : '';
}

/* ---------------------------------------------------------------- watching for new papers */
const EVERY = { week: ['Weekly', 'Monday'], day: ['Daily', 'tomorrow'] };
function startWatch(t, q, c) {
  const was = t.follow, how = /кажд[а-я]+ (день|утро)|ежедневн|раз в день|daily/i.test(q) ? 'day' : 'week'; t.follow = how;
  push(c, { k: 'act', icon: 'bell-ring', html: `Слежу за новыми статьями в теме «${esc(t.title)}»`, undo: () => { t.follow = was; } }); push(c, { k: 'watch', topic: t.id });
}
function stopWatch(t, c) { const was = t.follow; if (!was) { say(c, `За темой «${t.title}» я и так не слежу.`); return; } t.follow = ''; push(c, { k: 'act', icon: 'bell', html: `Больше не слежу за темой «${esc(t.title)}»`, undo: () => { t.follow = was; } }); }
const watchBody = (t) => `<div class="wt-r"><span>How often<small>Next check ${EVERY[t.follow][1]}, while SKAZ is open</small></span>${seg([['week', 'Weekly'], ['day', 'Daily']], t.follow, `wt-${t.id}`, 'How often')}</div>
  <ul class="wt-l"><li>Looking in the catalogues is free. The model reads only what is new.</li><li>At most 5 papers wait for you: a stronger one takes the place of a weaker one.</li><li>Nothing new, no message. Three portions left unopened, and it stops and says so.</li></ul>`;
const watchActs = (t) => { ACT[`wt-${t.id}`] = (el) => { t.follow = el.dataset.v; draw(); }; };
ACT['x-watch'] = (el) => { const t = tById(el.dataset.t); watchActs(t); openPop(el, () => (t.follow ? `<div class="pop-h"><b>Watching for new papers</b><small>${esc(t.title)}</small></div><div class="wt">${watchBody(t)}</div><button class="btn line wide" data-act="wt-off" data-t="${t.id}">Stop watching</button>` : ''), { key: 'watch', cls: 'w400', side: 'top', label: 'Watching for new papers', role: 'dialog' }); };
ACT['wt-off'] = (el) => { UI.pop = null; stopWatch(tById(el.dataset.t), tById(el.dataset.t)); };
/** What the user would find on Monday: one message for all topics. */
function monday() {
  const ts = openTopics().filter((t) => t.follow), hit = ts.filter((t) => t.next.length && !t.search).map((t) => { const ids = t.next.shift(), n = lastPortion(t) + 1; t.papers.push(...ids.map((id, i) => pp(id, n, i === 0, '', true))); t.nums = [t.nums[0] + 58, t.nums[1] + 21, t.nums[2] + 15, t.nums[3] + ids.length]; t.greeted = false; return [t.id, n]; });
  if (!hit.length) { say(AG, 'Новых статей нет. В приложении в этом случае не было бы и сообщения.'); return; }
  AG.cheer = Date.now() + 3600; push(AG, { k: 'report', hit, quiet: ts.filter((t) => !hit.some((h) => h[0] === t.id)).map((t) => t.id) });
}

/* ---------------------------------------------------------------- sorting: when papers pile up the specialist advises and the user decides */
const undecided = (t) => t.papers.filter((x) => !x.status && !ADDED.has(x.id)), crowded = (t) => undecided(t).length >= 5, SORT = {};
const adviceOf = (id) => ADVICE[id] || ['add', PAPERS[id].why];
function openSort(t) {
  const xs = undecided(t); if (!xs.length) { say(route.p.t === t.id ? t : AG, 'В этой теме нет статей, которые ждут решения.'); return; }
  SORT[t.id] = Object.fromEntries(xs.map((x) => [x.id, adviceOf(x.id)[0]])); PANE[t.id] = { kind: 'sort' }; t.greeted = true; UI.pop = null; if (route.p.t !== t.id) go('explore', { t: t.id }); else draw();
}
ACT['x-sort'] = (el) => openSort(tById(el.dataset.t));
ACT['so-set'] = (el) => { SORT[route.p.t][el.dataset.id] = el.dataset.v; draw(); };
function sortPane(t) {
  const s = SORT[t.id] || {}, xs = undecided(t).filter((x) => s[x.id]), n = (v) => xs.filter((x) => s[x.id] === v).length;
  return `<header class="tp-h"><span class="lbl">Sort papers</span><span class="sp"></span><button class="ib sm" data-act="x-pane-off" aria-label="Close" title="Close">${ic('x')}</button></header>
    <div class="tp-scroll" data-k="s-${t.id}"><h2>${plural(xs.length, 'paper waits', 'papers wait')} for you</h2><p class="t-meta">The specialist has marked what it would do. Change anything you disagree with.</p>
      <div class="so">${xs.map((x) => `<article data-k="so-${x.id}" data-v="${s[x.id]}"><button class="t" data-act="x-open" data-t="${t.id}" data-id="${x.id}"><b>${esc(PAPERS[x.id].t)}</b></button><p>${esc(adviceOf(x.id)[1])}${adviceOf(x.id)[2] ? `. ${esc(SAME[adviceOf(x.id)[2]])}` : ''}</p><span class="vseg" role="group" aria-label="What to do">${[['add', 'Keep'], ['away', 'Remove'], ['later', 'Later']].map(([v, l]) => `<button data-act="so-set" data-id="${x.id}" data-v="${v}" aria-pressed="${s[x.id] === v}">${l}</button>`).join('')}</span></article>`).join('')}</div>
      <div class="so-f"><small>Kept papers go to Materials. Of a removed one the dossier keeps a short trace, so it does not come back.</small><button class="btn fill" data-act="so-go"${n('add') + n('away') ? '' : ' disabled'}>${[n('add') && `Keep ${n('add')}`, n('away') && `Remove ${n('away')}`].filter(Boolean).join(', ') || 'Nothing to do'}</button></div></div>`;
}
ACT['so-go'] = () => {
  const t = convOf(), s = SORT[t.id], xs = undecided(t).filter((x) => s[x.id]), add = xs.filter((x) => s[x.id] === 'add'), away = xs.filter((x) => s[x.id] === 'away'), back = add.map((x) => putIn(x.id)); away.forEach((x) => { x.status = 'no'; x.reason = adviceOf(x.id)[1]; });
  PANE[t.id] = null; push(t, { k: 'act', icon: 'list-checks', html: `Разобрал: ${[add.length && `${add.length} в Materials`, away.length && `${away.length} убрал из темы`].filter(Boolean).join(', ')}.${away.length ? ` След от убранных остался в <button class="lnk" data-act="x-dossier" data-t="${t.id}">досье</button>` : ''}`, undo: () => { back.forEach((f) => f()); away.forEach((x) => { x.status = ''; }); } });
};
/** In the dossier: explanations the user kept, and traces of papers that were set aside. */
function asideHTML(t) {
  const bs = t.dossier.blocks || [], no = t.papers.filter((x) => x.status === 'no');
  return (bs.length ? `<div class="sec">Kept explanations</div>${bs.map((b) => `<section class="xblk" data-k="${b.id}"><div class="lbl">${BNAME[b.t]}<span class="sp"></span></div>${blockBody(b, b.id)}<div class="xb-f"><small>${BFROM[b.t]}</small></div></section>`).join('')}` : '')
    + (no.length ? `<div class="sec">Set aside<span class="note">not offered again, even as another version</span></div><ul class="trace">${no.map((x) => `<li data-k="tc-${x.id}"><span><b>${esc(PAPERS[x.id].s)}</b> · ${esc(PAPERS[x.id].a)}, ${PAPERS[x.id].y} · arXiv ${PAPERS[x.id].id}<small>${esc(PAPERS[x.id].q.gist[0])}</small><small>${x.reason ? `Why: ${esc(x.reason)}` : 'You chose «Not now»'}</small></span><button class="btn ghost sm" data-act="x-undo-no" data-t="${t.id}" data-id="${x.id}">Return</button></li>`).join('')}</ul>` : '');
}
const SAMEOPEN = new Set();
/** A paper with the same idea is folded under the main one instead of taking a place of its own. */
const sameHTML = (t, x) => { const open = SAMEOPEN.has(x.id); return `<div class="px-s" data-k="same-${x.id}"><button data-act="x-same" data-id="${x.id}" aria-expanded="${open}">${ic('layers')}<span>One more about the same: <b>${esc(PAPERS[x.id].s)}</b></span>${ic('chevron-down', 'cv2')}</button>${open ? `<p>${esc(SAME[ADVICE[x.id][2]])}</p><div class="acts">${decide(t, x.id)}<span class="sp"></span><button class="btn ghost sm" data-act="x-open" data-t="${t.id}" data-id="${x.id}">Open${ic('arrow-right')}</button></div>` : ''}</div>`; };
ACT['x-same'] = (el) => { const k = el.dataset.id; SAMEOPEN.has(k) ? SAMEOPEN.delete(k) : SAMEOPEN.add(k); draw(); };

const EXTRA_ITEMS = {
  pack: (c, it) => packHTML(it.p, ck(c)),
  sortme: (c, it, t) => { const n = undecided(t).length; return n ? `<section class="offer" data-k="${it.id}">${ic('list-checks')}<div><b>${plural(n, 'paper is', 'papers are')} waiting for your decision</b><small>I have marked what I would keep and what I would remove. You decide.</small></div><button class="btn line sm" data-act="x-sort" data-t="${t.id}">Sort papers</button></section>` : ''; },
  watch: (c, it, t) => { if (!t?.follow) return ''; watchActs(t); return `<section class="offer col1" data-k="${it.id}"><div class="wt">${watchBody(t)}</div></section>`; },
  report: (c, it) => { const hit = it.hit.map(([id, n]) => [tById(id), n]).filter(([t]) => t); return `<article class="turn2" data-k="${it.id}"><div class="ans"><p>За неделю новое появилось в ${['', 'одной теме', 'двух темах', 'трёх темах'][hit.length] || `${hit.length} темах`}.${it.quiet.length ? ` В остальных, за которыми слежу, пусто: ${it.quiet.map(tById).filter(Boolean).map((t) => `«${esc(t.title)}»`).join(', ')}.` : ''}</p></div>
    ${hit.map(([t, n]) => { const all = portionOf(t, n), xs = all.filter((x) => !ADVICE[x.id]?.[2]); return `<section class="rep" data-k="rp-${t.id}"><button class="rep-h" data-act="x-discuss" data-t="${t.id}">${face(t.id, 34, 'rep')}<b>${esc(t.title)}</b>${ic('arrow-right')}</button>${list(xs.map((x) => `<div class="item px-r" data-k="rr-${x.id}"><button class="t" data-act="x-open" data-t="${t.id}" data-id="${x.id}"><b>${esc(PAPERS[x.id].t)}</b><small>${x.main ? 'Start with this one. ' : ''}${esc(PAPERS[x.id].why)}</small></button>${decide(t, x.id)}</div>`).join(''))}${all.filter((x) => !xs.includes(x)).map((x) => sameHTML(t, x)).join('')}</section>`; }).join('')}</article>`; },
};

/* ---------------------------------------------------------------- when there are many topics */
const few = (ts) => (ts.length > 6 ? ts.slice(0, 5) : ts);
const restHTML = (ts) => (ts.length > 6 ? `<button class="chip" data-act="x-rest" aria-haspopup="menu">${ts.length - 5} more${ic('chevron-down')}</button>` : '');
ACT['x-rest'] = (el) => openPop(el, () => `<div class="pop-s">${openTopics().slice(5).map((t) => mi(face(t.id, 20, 'rest'), t.title, 'x-only', `data-id="${t.id}"`, statOnly === t.id ? okMark : '')).join('')}</div>`, { key: 'rest', label: 'More topics', cls: 'w340' });
const quiet = (t, all, q) => !q && all.length > 6 && !t.pinned && !t.search && !freshOf(t) && t.days > 21 && route.p.t !== t.id;
const quietHTML = (ts) => (ts.length ? `<button class="row quiet" data-act="x-quiet" aria-expanded="${archOpen}">${ic('moon')}<span class="t">Quiet for weeks</span><span class="n">${ts.length}</span>${ic('chevron-down', 'cv2')}</button>${archOpen ? list(ts.map(topicRow).join('')) : ''}` : '');
ACT['x-quiet'] = () => { archOpen = !archOpen; draw(); };
const manyOn = () => THEMES.some((t) => t.extra);
ACT['x-many'] = () => {
  UI.pop = null; if (manyOn()) { for (const t of THEMES.filter((x) => x.extra)) dropTopic(t); draw(); return; }
  MORE.forEach(([title, id, days, colour, shape], i) => THEMES.push({ id: 'more' + i, extra: true, title, face: { shape, colour, eyes: Object.keys(FACES.EYES)[i % Object.keys(FACES.EYES).length] }, days, talk: days, ask: title, follow: '', papers: [pp(id, 1, true)], next: [], full: [], nums: [40 + i * 9, 12 + i * 2, 8 + i, 1], by: { 2022: 1, 2023: 1 + (i % 3), 2024: 2 }, draft: '', busy: 0, cheer: 0, turns: [],
    dossier: { when: `Updated ${inLine(days)}`, tidy: '', found: [[PAPERS[id].says[0], [id]]], open: [TELL[id]], saved: [] } }));
  if (route.s !== 'explore' || route.p.t) go('explore'); draw();
};

/* ---------------------------------------------------------------- character window */
ACT['x-face'] = (el) => {
  const id = el.dataset.id, t = tById(id), look1 = () => lookOf(id), put = (k, v) => { look1()[k] = v; if (id === 'main') try { localStorage.setItem('skaz.r058.face', JSON.stringify(mainFace)); } catch { /* fine without it */ } draw(); };
  ACT['fc-set'] = (b) => put(b.dataset.k2, b.dataset.v);
  ACT['fc-mix'] = () => { const any = (o) => Object.keys(o)[Math.floor(Math.random() * Object.keys(o).length)]; put('shape', any(FACES.SHAPES)); put('colour', any(FACES.COLOURS)); put('eyes', any(FACES.EYES)); };
  const group = (k, title, all, px) => `<div class="fc-g"><div class="lbl">${title}</div><div class="fc-o">${Object.entries(all).map(([v, [l]]) => `<button aria-pressed="${look1()[k] === v}" data-act="fc-set" data-k2="${k}" data-v="${v}" title="${l}" aria-label="${l}">${k === 'colour' ? `<i style="background:${FACES.tint(v)}"></i>` : FACES.still({ ...look1(), [k]: v }, px)}</button>`).join('')}</div></div>`;
  UI.pop = null; openDialog('Character', () => `<div class="fcd"><div class="fcd-p">${face(id, 190, 'cfg', '', 'data-born')}<b>${t ? esc(t.title) : 'Explore'}</b><button class="btn line sm" data-act="fc-mix">${ic('rotate-ccw')}Surprise me</button></div><div>${group('shape', 'Shape', FACES.SHAPES, 40)}${group('colour', 'Colour', FACES.COLOURS)}${group('eyes', 'Eyes', FACES.EYES, 40)}</div></div>
    <div class="lbl">What it shows</div><div class="moods">${MOODS.map(([m, l]) => `<span>${face(id, 58, 'md-' + m, m)}<small>${l}</small></span>`).join('')}</div><div class="dlg-foot"><span class="sp"></span><button class="btn fill" data-act="dlg-close" data-focus>Done</button></div>`, { cls: 'fcw' });
};

/* ---------------------------------------------------------------- the reviewer's list: not a part of SKAZ */
const DEMO = [
  { t: 'Начать исследование', q: 'Изучи, что агентам стоит забывать' }, { t: 'Спросить, что получилось', q: 'Что там получилось по памяти агентов?' }, { t: 'Спросить одну деталь', q: 'Сколько токенов экономит Mem0?' },
  { t: 'Обсудить две темы сразу', q: 'Подходы из памяти агентов подойдут для harness?' }, { t: 'Вспомнить без подсказки', q: 'Слушай, а где мы остановились?' }, { t: 'Добавить статью по просьбе', q: 'Добавь первую статью по памяти в материалы' }, { t: 'Попросить следить', q: 'Следи за новыми статьями про память агентов' }, { t: 'Перейти в тему', q: 'Давай разберём память агентов подробнее' },
];
const DEMO_T = [{ t: 'Суть статьи с наглядным блоком', q: 'В чём суть MemGPT?' }, { t: 'Сравнить статьи таблицей', q: 'Сравни MemGPT и Generative Agents' }, { t: 'Спросить про другую тему', q: 'А что об этом есть в теме harness?' }, { t: 'Спросить то, чего он не знает', q: 'Какой у нас срок?' }, { t: 'Следующие статьи и разбор накопленных', q: 'Дальше' }];
const inTopic = (id, fn) => { const was = route.s === 'explore' && route.p.t === id; go('explore', id ? { t: id } : {}); setTimeout(fn, was ? 80 : 700); };
const brim = (key) => Object.assign(cx(key), { chat: 50, mat: 19 });
let guestNo = 0;
const DEMO_X = [
  ['Позвать гостя', 'По очереди: бабочка, стрекоза, журавль, мотылёк. Спугнуть можно курсором', () => { if (AG.turns.length) ACT['x-clean'](); inTopic('', () => { const c = ['butterfly', 'dragonfly', 'crane', 'moth'].filter((k) => pets().includes(k)); if (c.length) GUESTS.call(c[guestNo++ % c.length]); }); }],
  ['Довести тему до предела', 'Контекст 78 %, один вопрос, и он сжимается сам', () => inTopic('mem', () => { brim('mem'); send(tById('mem'), 'Что мне применить: MemGPT?'); })],
  ['То же в обычном чате', 'Те же полоска, строка и команды', () => { go('chats', { c: 'heat-c' }); setTimeout(() => { brim('heat-c'); sendMessage('When do heat pumps in rentals pay off?'); }, 700); }],
  ['Меню команд', 'Косая черта в пустом поле', () => inTopic('mem', () => { const f = $('#ag-field'); f.value = '/'; f.focus(); INPUT.ag('/', f); })],
  ['Поправить поиск на ходу', '«Дальше», а потом «Обзоры не бери»', () => inTopic('mem', () => { const t = tById('mem'); send(t, 'Дальше'); setTimeout(() => { if (t.search) send(t, 'Обзоры не бери'); }, 2600); })],
  ['Что придёт в понедельник', 'Одно сообщение по всем темам, за которыми следят', () => inTopic('', monday)],
];
ACT['x-demo'] = (el) => {
  const rowsOf = (xs, w) => xs.map((d, i) => `<button class="mi dm" data-act="x-demo-go" data-w="${w}" data-i="${i}"><span class="t">${d.t || d[0]}<small>${d.q ? `«${d.q}»` : d[1]}</small></span></button>`).join('');
  openPop(el, () => `<div class="pop-h"><b>Что попробовать</b><small>Это подсказка к макету, в SKAZ её не будет</small></div><div class="pop-l">Новое</div>${rowsOf(DEMO_X, 'x')}<button class="mi dm" data-act="x-many"><span class="t">${manyOn() ? 'Убрать лишние темы' : 'Показать десять тем'}<small>Как выглядит страница, когда тем много</small></span></button>
    <div class="pop-l">В окне Explore</div>${rowsOf(DEMO, 'a')}<div class="pop-l">Внутри темы «Память агентов»</div>${rowsOf(DEMO_T, 't')}${sepLine}<button class="mi" data-act="x-face" data-id="main">${ic('sparkles')}<span class="t">Персонаж и его состояния</span></button>
    <p class="pop-n">Статьи настоящие, пересказаны по аннотациям. Числа поиска, проценты контекста и ваши записи придуманы, модели внутри нет. Разбор здесь предлагается с 5 статей, в приложении с 15.</p>`, { key: 'demo', align: 'end', cls: 'w400 demo-p', label: 'Что попробовать', role: 'dialog' });
};
ACT['x-demo-go'] = (el) => { const w = el.dataset.w, i = +el.dataset.i; UI.pop = null; if (w === 'x') { DEMO_X[i][2](); draw(); return; } inTopic(w === 't' ? 'mem' : '', () => send(w === 't' ? tById('mem') : AG, (w === 't' ? DEMO_T : DEMO)[i].q)); };
if (!location.hash) history.replaceState(null, '', '#/explore');
