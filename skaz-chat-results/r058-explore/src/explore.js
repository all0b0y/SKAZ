/* Explore as one agent with topics (spec: .dev/docs/EXPLORE-AGENT-SPEC.md). The main agent talks, hands out work and reports; each topic has its own
   specialist, papers and dossier. There is no model here: replies are written for the demo and matched by a few words, and the page says so when it cannot answer. */
const run = { get state() { return THEMES.some((t) => t.search) ? 'running' : ''; } };
const AG = { turns: [], draft: '', busy: 0, cheer: 0, last: '', ghosts: {} };
const PANE = {};                       // topic id → { kind: 'paper' | 'dossier', id }
let morphFrom = '', statOnly = '', archOpen = false, topicQ = '', xEditNote = '', editDossier = false;
let mainFace = { shape: 'round', colour: 'ink', eyes: 'tall' };
try { Object.assign(mainFace, JSON.parse(localStorage.getItem('skaz.r058.face') || '{}')); } catch { /* the default look */ }
const ADDED = new Set(THEMES.flatMap((t) => t.papers.filter((x) => x.status === 'added').map((x) => x.id)));
for (const t of THEMES) Object.assign(t, { draft: '', busy: 0, cheer: 0 });
let talkNo = 0;
/** The last time the user spoke about a topic. Searches and pins don't count. */
const touch = (t) => { if (t && t !== AG) { t.talk = -(++talkNo); TALKS.push(t.id); } };

const tById = (id) => THEMES.find((t) => t.id === id);
const convOf = (p = route.p) => tById(p.t) || AG;
const here = (c) => route.s === 'explore' && convOf() === c;
const freshOf = (t) => t.papers.filter((x) => x.isNew).length;
const fresh = () => THEMES.reduce((n, t) => n + freshOf(t), 0);
const openTopics = () => THEMES.filter((t) => !t.archived).sort((a, b) => !!b.pinned - !!a.pinned || (b.search ? 1 : 0) - (a.search ? 1 : 0) || (freshOf(b) ? 1 : 0) - (freshOf(a) ? 1 : 0) || a.days - b.days);
const lastPortion = (t) => Math.max(0, ...t.papers.map((x) => x.portion));
const portionOf = (t, n) => t.papers.filter((x) => x.portion === n);
const mainPaper = (t) => (portionOf(t, lastPortion(t)).find((x) => x.main) || t.papers[0])?.id;

/* ---------------------------------------------------------------- characters: who looks how, and what they are doing now */
const lookOf = (id) => (id === 'main' ? mainFace : tById(id.replace('ghost:', ''))?.face || mainFace);
function moodOf(id) {
  if (id.startsWith('ghost:')) return 'search';
  if (id === 'nav') return AG.cheer > Date.now() || THEMES.some((t) => t.cheer > Date.now()) ? 'happy' : THEMES.some((t) => t.search) ? 'search' : AG.busy ? 'think' : 'idle';
  const c = id === 'main' ? AG : tById(id); if (!c) return 'idle';
  if (PACK[id]) return 'pack';
  if (c.cheer > Date.now()) return 'happy';
  if (c.search) return 'search';
  if (c.busy) return 'think';
  if (here(c) && c.turns.at(-1)?.k === 'ask' && !c.turns.at(-1).picked) return 'ask';
  if (here(c) && document.activeElement?.id === 'ag-field' && c.draft) return 'listen';
  if (id !== 'main' && !here(c) && (c.days > 13 || c.archived)) return 'sleep';
  return 'idle';
}
FACES.start({ gaze: GUESTS.gaze, look: lookOf, mood: moodOf, calm, dark: isDark, from: (id) => { if (id !== morphFrom) return null; setTimeout(() => { morphFrom = ''; }, 300); return mainFace; } });

/* ---------------------------------------------------------------- the conversation: one list of items, for the agent and for a topic */
function stick(c, smooth = true) { if (here(c)) after(() => { const s = $('#sheet .thread'); s?.scrollTo({ top: s.scrollHeight, behavior: smooth && !calm() ? 'smooth' : 'auto' }); }); }
function push(c, item) { item.id = uid('i'); c.turns.push(item); draw();
  if (item.k === 'brought' || item.k === 'report') { if (here(c)) after(() => { const s = $('#sheet .thread'), n = s?.querySelector(`[data-k="${item.id}"]`); if (n) s.scrollTo({ top: s.scrollTop + n.getBoundingClientRect().top - s.getBoundingClientRect().top - 72, behavior: calm() ? 'auto' : 'smooth' }); }); }
  else stick(c);
  return item; }
function later(c, ms, fn) { c.busy++; draw(); setTimeout(() => { c.busy--; fn(); draw(); }, calm() ? 250 : ms); }
let writer = 0;
function say(c, t, more = {}) {
  const it = push(c, { k: 'say', t, shown: calm() ? t.length : 0, done: calm(), ...more });
  fill(ck(c), it.block ? 7 : 5);
  if (!writer && !it.done) writer = setInterval(() => {
    const open = [AG, ...THEMES].flatMap((x) => x.turns.filter((i) => i.k === 'say' && !i.done).map((i) => [x, i]));
    if (!open.length) { clearInterval(writer); writer = 0; return; }
    for (const [x, i] of open) { i.shown += 7; if (i.shown >= i.t.length) i.done = true; if (here(x)) { const s = $('#sheet .thread'); if (s && s.scrollHeight - s.scrollTop - s.clientHeight < 130) after(() => { s.scrollTop = s.scrollHeight; }); } }
    if (route.s === 'explore') draw();
  }, 45);
  return it;
}
const paperChip = (id) => `<button class="cite pc" data-act="x-peek" data-id="${id}" title="${esc(PAPERS[id].t)}">${esc(PAPERS[id].s)}</button>`;
function rt(text) {
  const half = text.replace(/\[\[[^\]]*$/, ''), whole = (half.match(/\*\*/g) || []).length % 2 ? half.replace(/\*\*(?!.*\*\*)([^]*)$/, '$1') : half;
  const inline = (s) => esc(s).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>').replace(/\[\[(\w+)\]\]/g, (_, id) => paperChip(id));
  return whole.split('\n\n').filter(Boolean).map((p) => (p.startsWith('- ') ? `<ul>${p.split('\n').map((l) => `<li>${inline(l.replace(/^- /, ''))}</li>`).join('')}</ul>`
    : p.startsWith('~') ? `<p class="infer"><span class="who">SKAZ’s inference</span>${inline(p.slice(1).trim())}</p>` : p.startsWith('=') ? `<p class="said"><span class="who">From the paper</span>${inline(p.slice(1).trim())}</p>` : `<p>${inline(p)}</p>`)).join('');
}
const btns = (it) => (it.done && it.btns?.length ? `<div class="x-btns">${it.btns.map(([l, act, data = '', fill]) => `<button class="btn ${fill ? 'fill' : 'line'} sm" data-act="${act}" ${data}>${l}</button>`).join('')}</div>` : '');
const topicTag = (id, i) => { const t = tById(id); return t ? `<span class="tag tt">${face(id, 18, 'tag')}<span class="t">${esc(t.title)}</span>${i === undefined ? '' : `<button data-act="x-tag-del" data-i="${i}" data-id="${id}" aria-label="Leave out ${esc(t.title)}" title="Leave out">${ic('x')}</button>`}</span>` : ''; };
const meta = (id) => { const p = PAPERS[id]; return `${esc(p.a)} · ${p.y} · arXiv ${p.id}`; };
const decide = (t, id) => { const x = t.papers.find((y) => y.id === id); return ADDED.has(id) ? `<span class="t-meta okd">${ic('check')}In Materials</span>` : x?.status === 'no' ? `<button class="btn ghost sm" data-act="x-undo-no" data-t="${t.id}" data-id="${id}">Set aside · Undo</button>` : x?.status === 'keep' ? `<span class="t-meta okd">${ic('bookmark')}Kept in topic</span>`
  : `<button class="btn line sm" data-act="x-add" data-t="${t.id}" data-id="${id}">Add</button><button class="btn ghost sm" data-act="x-no" data-t="${t.id}" data-id="${id}">Not now</button>`; };
function portionHTML(t, n, inTopic) {
  const xs = portionOf(t, n), top = xs.find((x) => x.main) || xs[0], same = xs.filter((x) => x !== top && ADVICE[x.id]?.[2]), rest = xs.filter((x) => x !== top && !same.includes(x)); if (!top) return '';
  const p = PAPERS[top.id], open = PANE[t.id]?.id;
  return `<section class="px" data-k="px-${t.id}-${n}"><div class="px-m${inTopic && open === top.id ? ' on' : ''}"><div class="lbl">Start with this one<span class="sp"></span></div><button class="px-t" data-act="x-open" data-t="${t.id}" data-id="${top.id}"><b>${esc(p.t)}</b></button>
      <span class="t-meta">${meta(top.id)}</span><p>${esc(p.q.gist[0])}</p><span class="px-why">${ic('sparkles')}${esc(p.why)}</span>
      <div class="acts">${decide(t, top.id)}<span class="sp"></span><button class="btn ghost sm" data-act="x-open" data-t="${t.id}" data-id="${top.id}">Open${ic('arrow-right')}</button></div></div>
    ${rest.length ? `<div class="lbl near">Close to it<span class="sp"></span></div>${list(rest.map((x) => `<div class="item px-r" data-k="r-${x.id}"${inTopic && open === x.id ? ' aria-current="true"' : ''}><button class="t" data-act="x-open" data-t="${t.id}" data-id="${x.id}"><b>${esc(PAPERS[x.id].t)}</b><small>${esc(PAPERS[x.id].why)}</small></button>${decide(t, x.id)}</div>`).join(''))}` : ''}${same.map((x) => sameHTML(t, x)).join('')}</section>`;
}
function itemHTML(c, it, i) {
  const t = tById(it.topic);
  if (it.k === 'you') return `<div class="you" data-k="${it.id}">${esc(it.t)}</div>`;
  if (it.k === 'act') return `<div class="x-act" data-k="${it.id}">${ic(it.icon || 'check')}<span>${it.html}</span>${it.undo && !it.undone ? `<button class="lnk" data-act="x-undo" data-id="${it.id}">Undo</button>` : it.undone ? '<span class="t-meta">Undone</span>' : ''}</div>`;
  if (it.k === 'run') return t ? runHTML(t, it, c) : '';
  if (it.k === 'brought') return t ? `<article class="turn2" data-k="${it.id}">${c === AG ? `<div class="x-tags">${topicTag(t.id)}</div>` : ''}${it.t ? `<div class="ans">${rt(it.t)}</div>` : ''}${portionHTML(t, it.n, c !== AG)}
      <div class="x-btns">${c === AG ? `<button class="btn fill sm" data-act="x-discuss" data-t="${t.id}">Discuss in the topic</button>` : it.n === lastPortion(t) && !t.search ? `<button class="btn line sm" data-act="x-next">${t.next.length ? 'Next papers' : 'Search wider'}</button>` : ''}</div></article>` : '';
  if (EXTRA_ITEMS[it.k]) return EXTRA_ITEMS[it.k](c, it, t);
  if (it.k === 'note') return `<section class="noteto" data-k="${it.id}">${face('main', 26, 'note')}<div><div class="lbl">From the agent<span class="sp"></span>${xEditNote === it.id ? '' : `<button class="ib sm" data-act="x-note-edit" data-id="${it.id}" aria-label="Correct the note" title="Correct the note">${ic('pencil')}</button>`}</div>
      ${xEditNote === it.id ? `<form data-act="x-note-save" data-id="${it.id}"><textarea class="note-f" id="note-f" rows="2" aria-label="Note for the specialist">${esc(it.t)}</textarea><div class="x-btns"><button class="btn fill sm">Save</button><button type="button" class="btn ghost sm" data-act="x-note-off">Cancel</button></div></form>` : `<p>${esc(it.t)}</p>`}</div></section>`;
  if (it.k === 'ghost') return `<div class="x-ghost" data-k="${it.id}">${it.gone ? face(it.topic, 26, 'gh') : face('ghost:' + it.topic, 40, 'gh')}<span>${it.gone ? `Answered by a copy of <b>${esc(t?.title || '')}</b>. The copy is gone, the topic didn’t change.` : `Asking a copy of <b>${esc(t?.title || '')}</b>…`}</span></div>`;
  if (it.k === 'peek') return `<div class="x-ghost" data-k="${it.id}">${face('main', 26, 'pk')}<span>${it.gone ? 'Looked once in your chat with the agent. Access is closed again.' : 'Looking in your chat with the agent…'}</span></div>`;
  if (it.k === 'ask') return `<section class="askc" data-k="${it.id}" aria-label="The agent is asking"><div class="lbl">Question<span class="sp"></span></div><h3>${esc(it.t)}</h3><div class="hl-list"><span class="hl off" data-keep></span>${it.opts.map((o, n) => `<button class="item${it.picked === n ? ' picked' : ''}" data-act="x-pick" data-id="${it.id}" data-n="${n}"${it.picked !== undefined ? ' disabled' : ''}><kbd class="keyn">${n + 1}</kbd>${o.topic ? face(o.topic, 26, 'opt') : ''}<span class="t"><b>${esc(o.l)}</b><small>${esc(o.s)}</small></span>${ic(it.picked === n ? 'check' : 'arrow-right')}</button>`).join('')}</div></section>`;
  return `<article class="turn2" data-k="${it.id}">${it.topics?.length ? `<div class="x-tags">${it.topics.map((id, n) => topicTag(id, it.topics.length > 1 ? n : undefined)).join('')}${it.multi && it.done ? `<button class="tag add" data-act="x-tag-add" data-id="${it.id}">${ic('plus')}Topic</button>` : ''}</div>` : ''}
    <div class="ans">${rt(it.done ? it.t : it.t.slice(0, it.shown))}${it.done ? '' : '<span class="caret"></span>'}</div>${it.done && it.block ? blockHTML(it) : ''}${btns(it)}${it.done && it.others ? othersHTML(it) : ''}</article>`;
}
const thinking = (c) => (c.busy && !['ghost', 'peek'].includes(c.turns.at(-1)?.k) ? `<div class="working" data-k="busy">${spin()}Thinking…</div>` : '');

/* ---------------------------------------------------------------- composer */
function xComposer(c, home) {
  const has = c.draft.trim(), [, name, mark] = agentOf(agent.engine);
  return `<div class="cmp${home ? ' home' : ''}" data-k="xcmp">${home ? '' : ctxEdge(ck(c))}<textarea class="cmp__field" id="ag-field" data-in="ag" rows="1" placeholder="${c === AG ? 'What should we look into? Or ask about your topics… · / for commands' : 'Ask about this topic… · / for commands'}" aria-label="Message">${esc(c.draft)}</textarea>
    <div class="cmp-bar"><button class="cmp-chip" data-act="x-reach" aria-haspopup="dialog" title="Where it can look">${ic('library')}<span class="t">Science catalogues</span></button>${c.follow ? `<button class="cmp-chip" data-act="x-watch" data-t="${c.id}" aria-haspopup="dialog" title="Watching for new papers">${ic('bell-ring')}<span class="t">${EVERY[c.follow][0]}</span></button>` : ''}<span class="sp"></span>
      <button class="cmp-chip bare" data-act="agent-pop" aria-haspopup="dialog" title="Agent, model and reasoning">${brandMark(mark)}<span class="t">${modelName() === name ? name : modelName()}</span></button>
      <button class="cmp-go" data-act="ag-go" aria-label="Send" title="Send"${has ? '' : ' aria-disabled="true"'}>${ic('arrow-up')}</button></div></div>`;
}
INPUT.ag = (v, el) => { const c = convOf(), was = !!c.draft.trim(), cmd = v.match(/^\/(\S*)$/); c.draft = v; if (cmd) cmdPop(cmd[1], el, c); else if (isPop('cmd')) UI.pop = null; if (was !== !!v.trim() || cmd || UI.pop === null) draw(); };
ACT['ag-go'] = () => { const c = convOf(), t = c.draft.trim(); if (!t) return; c.draft = ''; const f = $('#ag-field'); if (f) f.value = ''; send(c, t); };
ACT['x-reach'] = (el) => openPop(el, () => `<div class="pop-h"><b>Where it can look</b><small>${convOf() === AG ? 'The agent reads your topics. Searching is done by specialists.' : 'This specialist searches science catalogues only.'}</small></div>
  <div class="pop-r"><span>OpenAlex and arXiv<small>Only short search phrases and paper IDs leave this Mac</small></span>${status('ok', 'Allowed')}</div><div class="pop-r"><span>The web, your files, connected apps<small>Closed for Explore</small></span>${status('', 'Closed')}</div>`, { key: 'reach', cls: 'w340', side: 'top', label: 'Where it can look', role: 'dialog' });
function send(c, text) {
  if (text.startsWith('/') && slashText(ck(c), text)) return;
  const start = c === AG && !AG.turns.length, box = start && $('#sheet .cmp')?.getBoundingClientRect(), fbox = start && $('#sheet .hero .fc')?.getBoundingClientRect();
  push(c, { k: 'you', t: text });
  if (start && !calm()) after(() => { for (const [q, b] of [['#sheet .dock .cmp', box], ['#sheet .dock .fc', fbox]]) { const n = $(q); if (!n || !b) continue; const r = n.getBoundingClientRect(), k = q.endsWith('.fc') ? b.width / r.width : 1;
    n.animate([{ transform: `translate(${b.left + b.width / 2 - r.left - r.width / 2}px, ${b.top + b.height / 2 - r.top - r.height / 2}px) scale(${k})` }, { transform: 'none' }], { duration: 520, easing: 'cubic-bezier(.16,1,.3,1)' }); } $('#ag-field')?.focus({ preventScroll: true }); });
  if (c !== AG) touch(c); else if (!NEW.test(text)) named(text).slice(0, 1).forEach(touch);   // a new topic is touched when it is created
  const reply = () => { if (PACK[ck(c)]) { setTimeout(reply, 200); return; } if (!steer(c, text)) (c === AG ? mainReply : topicReply)(c, text); };   // a question sent while the talk is being compacted waits for it
  reply();
}
/* in a narrow window the paper lies over the talk, so a question asked from it brings the talk back */
ACT['x-send'] = (el) => { if (el.closest('.tp-pane') && $('.tp').clientWidth <= 860) PANE[route.p.t] = null; send(convOf(), el.dataset.q); };

/* ---------------------------------------------------------------- the main agent: what was meant, and what it may do */
const NEW = /(^|[\s,])(изучи|изучим|найди|поищи|исследуй|разузнай|research|find|look into)(?=[\s,:])/i;
const named = (q) => THEMES.filter((t) => !t.archived && (t.words ? t.words.test(q) : t.title.toLowerCase().split(/\s+/).filter((w) => w.length > 4 && !/^(агент|стоит|какие|какой|какая|несколько|друг|можно|нужно)/.test(w)).some((w) => q.toLowerCase().includes(w.slice(0, 5)))));
const paperIn = (q, ids) => ids.find((id) => q.toLowerCase().includes(PAPERS[id].s.toLowerCase())) || (/втор/i.test(q) ? ids[1] : /трет/i.test(q) ? ids[2] : /перв/i.test(q) ? ids[0] : undefined);
const shownOf = (t) => { const n = lastPortion(t); return [...portionOf(t, n)].sort((a, b) => !!b.main - !!a.main).map((x) => x.id); };
const titleOf = (q) => { const s = q.replace(/^[^]*?(изучим|изучи|найди|поищи|исследуй|разузнай|research|find|look into)\s*(мне\s*)?(что[- ](то|нибудь)\s*)?(нов(ое|ые|ого)\s*)?(статьи|работы)?\s*[,:]?\s*((про|о|об|по|на тему)\s)?\s*/i, '').replace(/[.?!]+$/, '').trim() || 'Новая тема'; return clip(s[0].toUpperCase() + s.slice(1), 52); };
function mainReply(c, q) {
  const ts = named(q), t = ts[0] || (AG.last && tById(AG.last)) || null, sure = ts[0];
  if (/(не следи|перестань следить|хватит следить)/i.test(q) && t) { later(c, 500, () => stopWatch(t, AG)); return; }
  if (/(следи|отслежива|присылай|сообщай|watch)/i.test(q)) { later(c, 900, () => { if (t) startWatch(t, q, AG); else { const nt = newTopic(q.replace(/^[^]*?(следи|отслеживай|присылай|сообщай|watch)\s*(за|мне)?\s*(нов[а-я]+\s*)?(стать[а-я]+|работ[а-я]+)?\s*/i, 'Найди ')); push(c, { k: 'run', topic: nt.id, sid: nt.search.id }); startWatch(nt, q, AG); } }); return; }
  if (/(добав|сохрани)/i.test(q) && t && !/разбер|разобра/i.test(q)) { later(c, 700, () => addPaper(t, paperIn(q, shownOf(t)) || paperIn(q, t.papers.map((x) => x.id)) || shownOf(t)[0], AG)); return; }
  if (/(разбер|разобра|рассорт)[а-я]*\s+(накоп[а-я]+\s+)?стать/i.test(q) && t) { later(c, 700, () => { openSort(t); }); return; }
  if (/закреп/i.test(q) && t) { later(c, 500, () => { t.pinned = true; push(c, { k: 'act', icon: 'pin', html: `Закрепил «${esc(t.title)}»`, undo: () => { t.pinned = false; } }); }); return; }
  if (/архив/i.test(q) && t) { later(c, 500, () => archive(t, AG)); return; }
  if (/(найди|поищи)\s+(ещё|еще)|продолжи поиск/i.test(q) && sure) { later(c, 700, () => { say(c, `Поручаю это специалисту темы «${sure.title}». Новые статьи лягут туда, а здесь скажу, что пришло.`, { topics: [sure.id] }); nextPortion(sure, true); }); return; }
  if (NEW.test(q)) { later(c, 900, () => { const like = named(q)[0], nt = newTopic(q); push(c, { k: 'act', icon: 'plus', html: `Создал тему «${esc(nt.title)}» и отдал задачу её специалисту`, undo: () => dropTopic(nt) }); push(c, { k: 'run', topic: nt.id, sid: nt.search.id });
    if (like) say(c, `Похожее уже есть в теме «${like.title}».`, { btns: [['Open it', 'x-go', `data-t="${like.id}"`]] }); }); return; }
  if (/(разбер|обсуд|подробн|перейд|перейт|открой|верн[её]мся|поговор)/i.test(q) && !/помнишь|напомни/i.test(q)) {
    if (ts.length === 1) { later(c, 900, () => moveTo(sure, q)); return; }
    later(c, 700, () => chooseTopic(ts.length ? ts : openTopics().slice(0, 3), 'Какую тему открыть?', 'move', q)); return;
  }
  if (ts.length > 1) { later(c, 1500, () => across(ts.slice(0, 3).map((x) => x.id))); return; }
  if (/(напомни|помнишь|где мы|останов|что (там |у нас )?(получилось|нового|пришло|есть)|итог|кратко|чем законч)/i.test(q)) { later(c, 900, () => (ts.length === 1 ? recap(sure) : whereStopped())); return; }
  if (/(все[хм]? тем|всех темах|по всем)/i.test(q)) { later(c, 1500, () => across(openTopics().slice(0, 3).map((x) => x.id))); return; }
  if ((sure || t) && /(сколько|цифр|процент|как(ой|ая|ие|ое)\b|какой|какие|почему|зачем|чем |как )/i.test(q)) { askCopy(t, q); return; }
  if (sure) { later(c, 800, () => recap(sure)); return; }
  later(c, 600, () => say(c, /^(привет|здравств|добр|hi|hello)/i.test(q) ? 'Привет. Можно начать новое исследование или спросить о темах слева.' : 'В макете нет модели, поэтому на свободный вопрос ответа нет. В приложении я бы ответил по вашим темам, и новая тема при этом не появилась бы. Попробуйте один из примеров.',
    { btns: DEMO.slice(0, 3).map((d) => [d.t, 'x-send', `data-q="${esc(d.q)}"`]) }));
}
function recap(t, more = {}) {
  AG.last = t.id; const n = freshOf(t), d = t.dossier;
  say(AG, `${more.lead || ''}**${t.title}.** ${d.found[0][0]} ${d.found[0][1].map((x) => `[[${x}]]`).join(' ')}\n\n${n ? `Пришли новые статьи: ${shownOf(t).map((x) => `[[${x}]]`).join(', ')}. ` : ''}Осталось неясным: ${d.open[0][0].toLowerCase() + d.open[0].slice(1)}`, { topics: [t.id], btns: [['Go to the topic', 'x-discuss', `data-t="${t.id}"`, true], ['Open dossier', 'x-dossier', `data-t="${t.id}"`]], ...more });
}
function chooseTopic(ts, text, then, q = '') { push(AG, { k: 'ask', t: text, then, q, opts: ts.map((t) => ({ topic: t.id, l: t.title, s: t.dossier.open[0] })) }); }
ACT['x-pick'] = (el) => { const it = convOf().turns.find((x) => x.id === el.dataset.id); if (it?.picked === undefined) pickOpt(it, +el.dataset.n); };
function pickOpt(it, n) { it.picked = n; const t = tById(it.opts[n].topic); later(AG, 600, () => (it.then === 'move' ? moveTo(t, it.q) : it.then === 'watch' ? startWatch(t, '', AG) : it.then === 'dossier' ? ACT['x-dossier']({ dataset: { t: t.id } }) : recap(t))); }
/** Several topics in one answer. It reads their dossiers and writes to none of them. */
const PAIRS = { 'har|mem': 'Память стоит дать агенту как две-три понятные команды: найти, прочитать, записать. Подмешивать её молча в каждый запрос хуже: агент не управляет тем, что видит.',
  'cht|mem': 'Обе темы сходятся: главное не сколько хранить, а как потом найти. Досье может стать первым местом, где ищут.', 'cht|har': 'Поиск по чатам лучше сделать одной удобной командой, чем показывать агенту все разговоры.' };
function across(ids) {
  const ts = ids.map(tById), key = [...ids].sort().slice(0, 2).join('|');
  say(AG, ts.map((t) => `**${t.title}.** ${t.dossier.found[0][0]} ${t.dossier.found[0][1].map((x) => `[[${x}]]`).join(' ')}`).join('\n\n') + `\n\n~${PAIRS[key] || 'Прямой связи между этими темами в досье пока нет.'}`,
    { topics: ids, multi: true, btns: [['Save to a topic…', 'x-save-pop', `data-n="${AG.turns.length}"`]] });
}
ACT['x-tag-del'] = (el) => { const it = AG.turns.find((x) => x.topics?.length > 1 && x.id === el.closest('[data-k^="i-"]').dataset.k); const ids = it.topics.filter((_, i) => i !== +el.dataset.i); AG.turns.splice(AG.turns.indexOf(it), 1); later(AG, 700, () => (ids.length > 1 ? across(ids) : recap(tById(ids[0])))); };
ACT['x-tag-add'] = (el) => { const it = AG.turns.find((x) => x.id === el.dataset.id); openPop(el, () => openTopics().filter((t) => !it.topics.includes(t.id)).map((t) => mi(face(t.id, 20, 'pop'), t.title, 'x-tag-put', `data-id="${it.id}" data-t="${t.id}"`)).join('') || '<p class="pop-n">All topics are here.</p>', { key: 'tag-add', label: 'Add a topic' }); };
ACT['x-tag-put'] = (el) => { const it = AG.turns.find((x) => x.id === el.dataset.id), ids = [...it.topics, el.dataset.t]; closePop(); AG.turns.splice(AG.turns.indexOf(it), 1); later(AG, 700, () => across(ids)); };
/** One question through a copy of the specialist: it reads the topic, answers and is deleted. */
function askCopy(t, q) {
  AG.last = t.id; AG.busy++; const it = push(AG, { k: 'ghost', topic: t.id });
  setTimeout(() => {
    AG.busy--; it.gone = true; const n = AG.ghosts[t.id] = (AG.ghosts[t.id] || 0) + 1, all = t.papers.map((x) => x.id), id = paperIn(q, all) || paperIn(q, shownOf(t)) || shownOf(t)[0], p = PAPERS[id];
    const count = /сколько|цифр|процент|эконом/i.test(q), stems = q.toLowerCase().split(/[^\p{L}\d]+/u).filter((w) => w.length > 4).map((w) => w.slice(0, 5)), nums = p.says.filter((s) => /\d/.test(s)), close = nums.filter((s) => stems.some((w) => s.toLowerCase().includes(w)));
    const text = count && nums.length ? (close.length ? close : nums).join(' ') : p.q.gist[0];
    say(AG, `=${text} [[${id}]]\n\n~${count ? p.q.use[1] : p.q.gist[1]}`, { block: count && id === 'mem0' ? { t: 'bars' } : null, saveText: text, paper: id, btns: [['Save to the topic', 'x-save', `data-t="${t.id}" data-n="${AG.turns.length}"`], [n > 2 ? 'Third question in a row · go to the topic' : 'Go to the topic', 'x-discuss', `data-t="${t.id}"`, n > 2]] });
  }, calm() ? 300 : 2300); draw();
}
function saveTo(t, it) { const text = it.saveText || it.t.split('~').pop().trim(), row = [text, it.paper ? [it.paper] : []]; t.dossier.saved.push(row); t.dossier.when = 'Updated just now'; push(AG, { k: 'act', icon: 'bookmark-plus', html: `Записал в досье темы «${esc(t.title)}»`, undo: () => { t.dossier.saved.splice(t.dossier.saved.indexOf(row), 1); } }); }
ACT['x-save'] = (el) => saveTo(tById(el.dataset.t), AG.turns[+el.dataset.n]);
ACT['x-save-pop'] = (el) => { const it = AG.turns[+el.dataset.n]; openPop(el, () => `<div class="pop-l">Save the conclusion to</div>${it.topics.map((id) => mi(face(id, 20, 'pop'), tById(id).title, 'x-save-put', `data-t="${id}" data-n="${el.dataset.n}"`)).join('')}`, { key: 'save-to', label: 'Save to a topic' }); };
ACT['x-save-put'] = (el) => { closePop(); saveTo(tById(el.dataset.t), AG.turns[+el.dataset.n]); };

function addPaper(t, id, c = convOf()) {
  if (ADDED.has(id)) { say(c, `[[${id}]] уже в Materials.`); return; }
  push(c, { k: 'act', html: `Добавил «${esc(PAPERS[id].s)}» в Materials`, undo: putIn(id) });
}
/** Puts a paper into Materials and returns the way back. */
function putIn(id) {
  const p = PAPERS[id], m = M(uid('x'), p.t, 'pdf', openFolder, p.a, p.y, 'Paper', null, 0, 'Explore', { status: 'processing', progress: 4, step: 'Getting the text', fragments: p.says.map((x, i) => ({ id: uid('fr'), seg: i + 1, role: 'p', text: x, page: 1 })) });
  ADDED.add(id); MATERIALS.unshift(m); return () => { ADDED.delete(id); MATERIALS.splice(MATERIALS.indexOf(m), 1); };
}
ACT['x-add'] = (el) => addPaper(tById(el.dataset.t), el.dataset.id);
ACT['x-no'] = (el) => { tById(el.dataset.t).papers.find((x) => x.id === el.dataset.id).status = 'no'; draw(); };
ACT['x-undo-no'] = (el) => { tById(el.dataset.t).papers.find((x) => x.id === el.dataset.id).status = ''; draw(); };
ACT['x-undo'] = (el) => { const it = convOf().turns.find((x) => x.id === el.dataset.id); it.undone = true; it.undo(); draw(); };

/* ---------------------------------------------------------------- searching: a new topic, or the next papers of an old one */
function newTopic(q) {
  const look = NEW_FACES[(THEMES.length - 3) % NEW_FACES.length], forget = /забы/i.test(q), team = /несколько агент|передают/i.test(q), ids = forget ? ['bank', 'gen', 'amem'] : team ? ['hands', 'gen'] : ['react', 'codeact'];
  const t = { id: uid('t'), title: titleOf(q), face: look, days: 0, ask: titleOf(q), follow: '', talk: 0, log: forget ? 'forget' : 'any', papers: [], next: [ids], full: [], nums: [112, 34, 15, ids.length], by: { 2021: 1, 2022: 3, 2023: 4, 2024: 4 }, draft: '', busy: 0, cheer: 0, sample: !forget && !team,
    dossier: { when: 'Updated just now', tidy: '', found: ids.map((id) => [PAPERS[id].says[0], [id]]), open: ['Что из этого проверить на своих разговорах?'], saved: [] }, turns: [{ k: 'you', t: q, id: uid('i') }] };
  THEMES.push(t); AG.last = t.id; touch(t); search(t, true); return t;
}
function dropTopic(t) { clearInterval(t.timer); t.search = null; THEMES.splice(THEMES.indexOf(t), 1); AG.turns.filter((x) => x.topic === t.id).forEach((x) => { x.off = true; }); if (AG.last === t.id) AG.last = ''; if (route.p.t === t.id) go('explore'); }
function nextPortion(t, fromMain) {
  if (t.search) return;
  if (!t.next.length) { say(fromMain ? AG : t, 'В макете статьи этой темы закончились. В приложении поиск расширился бы ещё на 15 статей.'); return; }
  search(t, fromMain); if (fromMain) push(AG, { k: 'run', topic: t.id, sid: t.search.id });
}
function search(t, fromMain) {
  t.search = { id: uid('s'), at: 0, sub: 0, notes: [] }; factsOf(t, t.search.id); push(t, { k: 'run', topic: t.id, sid: t.search.id });
  t.timer = setInterval(() => {
    const s = here(t) && $('#sheet .thread'); if (s && s.scrollHeight - s.scrollTop - s.clientHeight < 200) after(() => { s.scrollTop = s.scrollHeight; });   // the card grows while it works
    if (++t.search.sub < SUB) { if (route.s === 'explore') draw(); return; }
    t.search.sub = 0;
    if (++t.search.at < STEPS.length) { if (route.s === 'explore' || !document.hidden) draw(); return; }
    clearInterval(t.timer); const ids = t.next.shift(), n = lastPortion(t) + 1; [AG, t].forEach((c) => c.turns.filter((x) => x.sid === t.search.id).forEach((x) => { x.notes = t.search.notes; })); t.search = null; t.days = 0; t.cheer = Date.now() + 5200;
    if (n > 1) t.nums = [t.nums[0] + 58, t.nums[1] + 21, t.nums[2] + 15, t.nums[3] + ids.length];
    t.papers.push(...ids.map((id, i) => pp(id, n, i === 0, '', !here(t))));
    const text = (t.sample ? 'Макет не ходит в каталоги, поэтому здесь для примера статьи из другой темы.\n\n' : '') + `Пришло: одна главная статья и ${ids.length - 1 === 1 ? 'одна' : 'две'} рядом. Советую начать с [[${ids[0]}]].`;
    push(t, { k: 'brought', topic: t.id, n, t: text }); t.greeted = true; if (crowded(t)) push(t, { k: 'sortme', topic: t.id });
    if (fromMain) { AG.cheer = Date.now() + 3600; push(AG, { k: 'brought', topic: t.id, n, t: text }); }
    if (!here(t) && !here(AG)) toast(`«${clip(t.title, 34)}»: ${plural(ids.length, 'new paper', 'new papers')}`, 'ok', ['Open', () => go('explore', { t: t.id })]);
    draw();
  }, calm() ? 70 : 270);
  draw();
}
ACT['x-stop'] = (el) => { const t = tById(el.dataset.t); clearInterval(t.timer); [AG, t].forEach((c) => c.turns.filter((x) => x.sid === t.search?.id).forEach((x) => { x.off = true; })); if (t.search) FACTS[t.search.id].at = t.search.at; t.search = null; draw(); };
ACT['x-next'] = () => { const t = convOf(); push(t, { k: 'you', t: 'Дальше' }); nextPortion(t, false); };

/* ---------------------------------------------------------------- moving: the agent hands the talk to a specialist */
function moveTo(t, q) {
  const asks = AG.turns.filter((x) => x.k === 'you').map((x) => x.t), prev = asks.filter((x) => x !== q && !NEW.test(x) && named(x).includes(t)).at(-1), two = AG.turns.filter((x) => x.topics?.includes(t.id) && x.topics.length > 1).at(-1);
  const other = two && tById(two.topics.find((x) => x !== t.id));
  const note = 'Хочет разобрать эту тему подробнее.' + (other ? ` Интересует связь с темой «${other.title}».` : prev ? ` Перед этим был вопрос: «${clip(prev, 90)}».` : '');
  push(AG, { k: 'act', icon: 'arrow-right', html: `Перешли в тему <button class="lnk" data-go="explore?t=${t.id}">${esc(t.title)}</button>` });
  handoff(t, note);
}
function handoff(t, note) {
  morphFrom = t.id; t.greeted = true; t.days = 0; push(t, { k: 'note', t: note });
  if (innerWidth > 1180) PANE[t.id] = { kind: 'paper', id: mainPaper(t) };
  go('explore', { t: t.id }); reveal(t); later(t, 1700, () => greet(t, note));
}
const askBtn = (l, q, fill) => [l, 'x-send', `data-q="${esc(q)}"`, fill];
function greet(t, note) {
  const a = t.papers[0]?.id, b = mainPaper(t), about = note.match(/вопрос: «(.+?)»/)?.[1], link = note.match(/связь с темой «(.+?)»/)?.[1];
  say(t, `${link ? `Вижу, вас интересует связь этой темы с «${link}».` : about ? `Вижу, вас интересует вопрос: «${about}»` : 'Вижу, вы хотите разобрать эту тему подробнее.'}\n\n${a !== b ? `В прошлый раз мы закончили на [[${a}]], с тех пор пришла [[${b}]].` : `Главная статья здесь — [[${b}]].`} С чего начнём?`,
    { btns: [askBtn(`В чём суть ${PAPERS[b].s}`, `В чём суть ${PAPERS[b].s}?`, true), ...(a !== b ? [askBtn(`Сравнить с ${PAPERS[a].s}`, `Сравни ${PAPERS[a].s} и ${PAPERS[b].s}`)] : []), askBtn('Что осталось неясным', 'Что осталось неясным?')] });
}
ACT['x-discuss'] = (el) => moveTo(tById(el.dataset.t), '');
ACT['x-go'] = (el) => go('explore', { t: el.dataset.t });
ACT['x-note-edit'] = (el) => { xEditNote = el.dataset.id; draw(); after(() => { const f = $('#note-f'); f?.focus(); f?.setSelectionRange(f.value.length, f.value.length); }); };
ACT['x-note-off'] = () => { xEditNote = ''; draw(); };
ACT['x-note-save'] = (el) => { const t = convOf(), it = t.turns.find((x) => x.id === el.dataset.id), v = $('#note-f').value.trim(); xEditNote = ''; if (v && v !== it.t) { it.t = v; later(t, 1100, () => say(t, 'Понял, записку исправил. Держу в голове это, а не прежний вариант. С чего начнём?', { btns: [askBtn(`В чём суть ${PAPERS[mainPaper(t)].s}`, `В чём суть ${PAPERS[mainPaper(t)].s}?`, true), askBtn('Что осталось неясным', 'Что осталось неясным?')] })); } draw(); };

/* ---------------------------------------------------------------- a specialist: knows its topic, other dossiers, and the main chat only when asked */
const Q4 = [['gist', 'В чём суть', /суть|о ч[её]м (она|эта|стат)/i], ['use', 'Что мне применить', /примен|взять|использ/i], ['not', 'Чего из неё не следует', /не след|нельзя|огранич/i], ['against', 'С чем спорит', /спор|против/i]];
function topicReply(t, q) {
  const ids = t.papers.map((x) => x.id), cur = PANE[t.id]?.kind === 'paper' ? PANE[t.id].id : mainPaper(t), id = paperIn(q, ids) || cur, others = named(q).filter((x) => x !== t), four = Q4.find((x) => x[2].test(q));
  if (/чат[а-я]* с агентом|основн|главн(ый|ом|ого) (чат|агент)/i.test(q)) { t.busy++; const it = push(t, { k: 'peek' }); setTimeout(() => { t.busy--; it.gone = true; const mine = AG.turns.filter((x) => x.k === 'you').slice(-1)[0]?.t;
    say(t, `В разговоре с агентом вы решили начать с простого: досье, без графа. Срок до марта.${mine ? `\n\nПоследнее, о чём вы там говорили: «${clip(mine, 90)}».` : ''}`); }, calm() ? 300 : 1900); return; }
  if (/срок|решили|договорил|говорил|обсуждали/i.test(q) && !others.length) { later(t, 900, () => say(t, 'В этой теме об этом ничего нет. Могу один раз поискать в вашем разговоре с агентом.', { btns: [askBtn('Поискать там', 'Посмотри, что мы решили в чате с агентом', true)] })); return; }
  if (/(не следи|перестань следить)/i.test(q)) { later(t, 500, () => stopWatch(t, t)); return; }
  if (/(следи|отслежива|присылай|сообщай)/i.test(q)) { later(t, 800, () => startWatch(t, q, t)); return; }
  if (/(разбер|разобра|рассорт|отбер).*стать|что (оставить|сохранить)|лишн/i.test(q)) { later(t, 500, () => openSort(t)); return; }
  if (/сравн/i.test(q)) { const two = ids.filter((x) => q.toLowerCase().includes(PAPERS[x].s.toLowerCase())), [a, b] = two.length > 1 ? two : [ids[0], cur === ids[0] ? ids[1] : cur];
    later(t, 1500, () => say(t, b ? (TRAITS[a] && TRAITS[b] ? `Разница в том, кто решает, что хранить.\n\n~${VERDICT[[a, b].sort().join('|')] || PAPERS[a].q.against[1]}` : `=[[${a}]]: ${PAPERS[a].says[0]}\n\n=[[${b}]]: ${PAPERS[b].says[0]}\n\n~${PAPERS[a].q.against[1]}`) : 'В этой теме пока одна статья, сравнивать не с чем.', { block: b && TRAITS[a] && TRAITS[b] ? { t: 'compare', ids: [a, b, ...ids.filter((x) => TRAITS[x] && x !== a && x !== b)].slice(0, 3) } : null })); return; }
  if (others.length && !four) { const o = others[0]; later(t, 1400, () => say(t, `В досье темы «${o.title}» есть вывод: ${o.dossier.found[0][0][0].toLowerCase() + o.dossier.found[0][0].slice(1)} ${o.dossier.found[0][1].map((x) => `[[${x}]]`).join(' ')}\n\n~${PAIRS[[t.id, o.id].sort().join('|')] || 'Прямой связи с этой темой там пока нет.'}`, { topics: [o.id] })); return; }
  if (four) { later(t, 1200, () => { if (innerWidth > 1180) PANE[t.id] = { kind: 'paper', id }; const [p, i] = PAPERS[id].q[four[0]]; say(t, `=${p} [[${id}]]\n\n~${i}`, { block: four[0] === 'gist' && id === 'memgpt' ? { t: 'levels', n: 3, seen: 3 } : four[0] === 'gist' && id === 'mem0' ? { t: 'bars' } : null, btns: Q4.filter((x) => x !== four).map((x) => askBtn(x[1], `${x[1]}: ${PAPERS[id].s}?`)) }); }); return; }
  if (/неясн|открыт/i.test(q)) { later(t, 900, () => say(t, `Вот что пока без ответа:\n\n${t.dossier.open.map((x) => `- ${x}`).join('\n')}`, { btns: [askBtn('Найти статьи об этом', 'Найди ещё статьи', true)] })); return; }
  if (/добав/i.test(q)) { later(t, 500, () => addPaper(t, id, t)); return; }
  if (/дальше|ещ[её]|следующ|найди|поищи/i.test(q)) { later(t, 600, () => nextPortion(t, false)); return; }
  if (/полн[а-я]* текст|целиком/i.test(q)) { readFull(t, id); return; }
  later(t, 700, () => say(t, 'В макете нет модели, поэтому здесь работают только готовые вопросы. В приложении я бы ответил по статьям этой темы.', { btns: [askBtn('В чём суть', `В чём суть ${PAPERS[cur].s}?`, true), askBtn('Что осталось неясным', 'Что осталось неясным?'), askBtn('Дальше', 'Дальше')] }));
}
function readFull(t, id) { if (t.full.includes(id)) return; later(t, 1800, () => { t.full.push(id); push(t, { k: 'act', icon: 'file-text', html: `Прочитал «${esc(PAPERS[id].s)}» целиком. В макете ответы всё равно по аннотации` }); }); }
ACT['x-full'] = (el) => readFull(convOf(), el.dataset.id);
ACT['x-open'] = (el) => { const id = el.dataset.t; PANE[id] = { kind: 'paper', id: el.dataset.id }; editDossier = false; if (route.p.t !== id) go('explore', { t: id }); else draw(); after(() => { const s = $('.tp-scroll'); if (s) s.scrollTop = 0; }); };
ACT['x-dossier'] = (el) => { const id = el.dataset.t || route.p.t, on = route.p.t === id && PANE[id]?.kind === 'dossier'; PANE[id] = on ? null : { kind: 'dossier' }; editDossier = false; UI.pop = null; if (route.p.t !== id) go('explore', { t: id }); else draw(); };
ACT['x-pane-off'] = () => { PANE[route.p.t] = null; editDossier = false; draw(); };
ACT['x-peek'] = (el) => { const id = el.dataset.id, t = (route.p.t && convOf().papers?.some((x) => x.id === id) ? convOf() : null) || THEMES.find((x) => x.papers.some((y) => y.id === id)), p = PAPERS[id];
  if (t && here(t)) { PANE[t.id] = { kind: 'paper', id }; draw(); return; }
  openPop(el, () => `<div class="peek"><b>${esc(p.t)}</b><span class="t-meta">${meta(id)}</span><p>${esc(p.q.gist[0])}</p>${t ? `<button class="btn line sm" data-act="x-open" data-t="${t.id}" data-id="${id}">Open in «${esc(clip(t.title, 26))}»</button>` : ''}</div>`, { key: 'peek-' + id, cls: 'w340', label: p.s, role: 'dialog' }); };

/* ---------------------------------------------------------------- right side of a topic: a paper or the dossier */
function paperPane(t, id) {
  const p = PAPERS[id], full = t.full.includes(id);
  return `<header class="tp-h"><span class="lbl">Paper</span><span class="sp"></span>${decide(t, id)}<button class="ib sm" data-act="x-pane-off" aria-label="Close" title="Close">${ic('x')}</button></header>
    <div class="tp-scroll" data-k="p-${id}"><h2>${esc(p.t)}</h2><p class="t-meta">${esc(p.a)} · ${p.y} · <a class="lnk" href="https://arxiv.org/abs/${p.id}" target="_blank" rel="noreferrer">arXiv ${p.id}</a></p><span class="px-why">${ic('sparkles')}${esc(p.why)}</span>
      <div class="q4">${Q4.map(([, l]) => `<button class="q4-b" data-act="x-send" data-q="${l}: ${esc(p.s)}?"><span>${l}</span>${ic('arrow-right')}</button>`).join('')}</div>
      <div class="sec">What the paper says</div><ul class="xsays">${p.says.map((s) => `<li>${esc(s)}</li>`).join('')}</ul>
      <div class="full">${ic(full ? 'circle-check' : 'file-text')}<span><b>${full ? 'Read in full' : 'Only the abstract was read'}</b><small>${full ? 'Answers can point to a page' : 'Enough for the first look. The full text takes a few minutes.'}</small></span>${full ? '' : `<button class="btn line sm" data-act="x-full" data-id="${id}">Read in full</button>`}</div></div>`;
}
function dossierPane(t) {
  const d = t.dossier, ed = editDossier ? ' contenteditable="plaintext-only" spellcheck="false"' : '', line = ([text, ids]) => `<li><span${ed}>${esc(text)}</span> ${ids.map(paperChip).join(' ')}</li>`;
  return `<header class="tp-h"><span class="lbl">Dossier</span><span class="sp"></span><button class="btn ${editDossier ? 'fill' : 'line'} sm" data-act="x-dos-edit">${editDossier ? 'Done' : 'Edit'}</button><button class="ib sm" data-act="x-pane-off" aria-label="Close" title="Close">${ic('x')}</button></header>
    <div class="tp-scroll" data-k="d-${t.id}-${editDossier}"${editDossier ? ' data-keep' : ''}><h2${ed}>${esc(t.ask)}</h2><p class="t-meta">${d.when} · kept by the specialist</p>${d.tidy ? `<p class="tidy">${ic('moon')}<span>${d.tidy}</span><button class="lnk" data-act="x-tidy">Undo</button></p>` : ''}
      <div class="sec">What we know</div><ul class="xsays">${d.found.map(line).join('')}</ul>${d.saved.length ? `<div class="sec">Saved from the agent</div><ul class="xsays">${d.saved.map(line).join('')}</ul>` : ''}
      <div class="sec">Still unclear</div><ul class="xsays open">${d.open.map((x) => `<li><span${ed}>${esc(x)}</span></li>`).join('')}</ul>
      <div class="sec">Papers<span class="note">${t.papers.filter((x) => x.status !== 'no').length}</span></div>${list(t.papers.filter((x) => x.status !== 'no').map((x) => row({ icon: ADDED.has(x.id) ? 'check' : 'file-text', text: PAPERS[x.id].t, right: PAPERS[x.id].y, act: 'x-open', data: `data-t="${t.id}" data-id="${x.id}"` })).join(''))}
      ${asideHTML(t)}<div class="sec">Searches<span class="note">${t.nums[0]} found · ${t.nums[1]} on topic · ${t.nums[2]} compared</span></div></div>`;
}
ACT['x-dos-edit'] = () => { if (editDossier) { const t = convOf(), n = $$('.tp-scroll [contenteditable]').map((x) => x.textContent.trim()), d = t.dossier; t.ask = n.shift() || t.ask; for (const r of d.found) r[0] = n.shift() || r[0]; for (const r of d.saved) r[0] = n.shift() || r[0]; d.open = d.open.map((x) => n.shift() || x); d.when = 'Updated just now'; } editDossier = !editDossier; draw(); };
ACT['x-tidy'] = () => { convOf().dossier.tidy = ''; toast('Last night’s changes are undone', 'ok'); draw(); };

/* ---------------------------------------------------------------- pages */
const demoBtn = () => `<button class="demo" data-act="x-demo" aria-haspopup="menu">${ic('wand-sparkles')}Макет: что попробовать</button>`;
function topicView(t) {
  const pane = PANE[t.id];
  return `<div class="view tp" data-k="tp-${t.id}"><div class="tp-in"${pane ? ' data-pane' : ''}><div class="tp-chat ch">
      <div class="tp-bar"><button class="backp" data-go="explore" aria-label="Back to Explore" title="Back to Explore">${ic('arrow-left')}Back to${face('main', 24, 'back', '', 'data-live')}</button><span class="sp"></span><button class="btn ghost sm" data-act="x-dossier" data-t="${t.id}" aria-pressed="${pane?.kind === 'dossier'}">${ic('book-open')}Dossier</button><button class="btn ghost sm" data-act="x-papers" aria-haspopup="menu">${ic('file-text')}${plural(t.papers.length, 'paper', 'papers')}</button><button class="ib sm" data-act="x-more" data-id="${t.id}" aria-label="More" title="More" aria-haspopup="menu">${ic('ellipsis')}</button></div>
      <div class="thread" data-scroll><div class="col">${t.turns.map((it, i) => { it.id ??= uid('i'); return itemHTML(t, it, i); }).join('')}${thinking(t)}</div></div><div class="dock">${face(t.id, 62, 'dock')}${xComposer(t)}</div></div>
    ${pane ? `<section class="tp-pane" aria-label="${pane.kind === 'paper' ? 'Paper' : pane.kind === 'sort' ? 'Sort papers' : 'Dossier'}">${pane.kind === 'paper' ? paperPane(t, pane.id) : pane.kind === 'sort' ? sortPane(t) : dossierPane(t)}</section>` : ''}</div></div>`;
}
function agentView() {
  if (AG.turns.length) return `<div class="view ch agv" data-k="ag-chat"><div class="thread" data-scroll><div class="col">${AG.turns.map((it, i) => itemHTML(AG, it, i)).join('')}${thinking(AG)}</div></div><div class="dock">${face('main', 62, 'dock')}${xComposer(AG)}</div></div>`;
  const hints = HINTS.filter((h) => !h.off);
  return `<div class="view pg agv" data-scroll data-k="ag-start"><div class="pg-in"><canvas class="guests" data-keep data-k="guests" aria-hidden="true"></canvas><section class="hero">
      <button class="hero-f" data-act="x-face" data-id="main" aria-label="Change the character" title="Change the character">${face('main', 168, 'hero', '', 'data-born')}</button><div class="hero-c">${xComposer(AG, true)}</div>
      ${hints.length ? `<div class="hints">${list(hints.map((h) => `<div class="item hint" data-k="${h.id}">${ic(h.icon)}<button class="t" data-act="x-send" data-q="${esc(h.q)}"><b>${esc(h.t)}</b><small>${h.from}</small></button><button class="ib sm" data-act="x-hint-off" data-id="${h.id}" aria-label="Not interested" title="Not interested">${ic('x')}</button></div>`).join(''))}</div>` : ''}</section>${stats()}</div></div>`;
}
ACT['x-hint-off'] = (el) => { HINTS.find((h) => h.id === el.dataset.id).off = true; draw(); };

/* the start page's numbers, in the language of Study */
function stats() {
  const ts = openTopics(), news = ts.filter(freshOf), n = fresh(), most = Math.max(...DAYS7.map((d) => d[1]), 1), total = DAYS7.reduce((a, d) => a + d[1], 0), kept = DAYS7.reduce((a, d) => a + d[2], 0);
  const years = [2020, 2021, 2022, 2023, 2024, 2025], only = tById(statOnly);
  const col = (y) => ts.flatMap((t) => t.papers.filter((x) => PAPERS[x.id].y === y).map((x) => `<button class="yd${ADDED.has(x.id) ? ' in' : ''}${only && only !== t ? ' dim' : ''}" style="--c:${FACES.tint(t.face.colour)}" data-act="x-open" data-t="${t.id}" data-id="${x.id}" data-tip="${esc(PAPERS[x.id].t)} · ${esc(t.title)}" aria-label="${esc(PAPERS[x.id].t)}"></button>`)).join('')
    + '<i class="yd z"></i>'.repeat((only ? [only] : ts).reduce((a, t) => a + (t.by[y] || 0), 0));
  return `<div class="bento xb"><section class="card now"><div class="h">Brought for you</div>${n ? `<div class="nrow"><span class="n">${n}</span><span><b>${n === 1 ? 'new paper' : 'new papers'} in ${plural(news.length, 'topic', 'topics')}</b><small>one to start with, the rest close to it</small></span></div>${list(news.map((t) => `<button class="item" data-k="nw-${t.id}" data-go="explore?t=${t.id}">${face(t.id, 30, 'new')}<span class="t"><b>${esc(t.title)}</b><small>${esc(PAPERS[mainPaper(t)].t)}</small></span>${ic('arrow-right')}</button>`).join(''))}`
      : '<p class="x-none">Nothing new. Ask for more papers in any topic.</p>'}</section>
    <section class="card"><div class="h">Last 7 days<span class="note">${total} discussed · ${kept} added</span></div><ol class="d7" aria-label="Papers discussed by day">${DAYS7.map(([d, a, b], i) => `<li${i === 6 ? ' class="today"' : ''} data-tip="${plural(a, 'paper', 'papers')} discussed, ${b} added"><span class="d7-c" style="--m:${most}">${'<i></i>'.repeat(a - b)}${'<i class="in"></i>'.repeat(b)}</span>${d}</li>`).join('')}</ol></section>
    <section class="card"><div class="h">Papers by year<span class="note">click a dot to open it</span></div><div class="yc">${years.map((y) => `<div><span class="yc-c">${col(y)}</span><small>${y}</small></div>`).join('')}</div>
      <div class="yc-l">${few(ts).map((t) => `<button class="chip" aria-pressed="${statOnly === t.id}" data-act="x-only" data-id="${t.id}"><i style="background:${FACES.tint(t.face.colour)}"></i>${esc(clip(t.title, 24))}</button>`).join('')}${restHTML(ts)}</div><p class="yc-k"><span><i class="yd in"></i>In Materials</span><span><i class="yd"></i>Shown to you</span><span><i class="yd z"></i>Compared only</span></p></section>
    <section class="card"><div class="h">From catalogues to you</div><table class="fun"><thead><tr><th></th><th>Found</th><th>On topic</th><th>Compared</th><th>Shown</th></tr></thead><tbody>${few(ts).map((t) => `<tr data-go="explore?t=${t.id}"><td>${face(t.id, 24, 'fun')}</td>${t.nums.map((v, i) => `<td><b>${v}</b><span class="fb"><i style="width:${Math.round(Math.sqrt(v / Math.max(...ts.map((x) => x.nums[0]))) * 100)}%;background:${i === 3 ? FACES.tint(t.face.colour) : ''}"></i></span></td>`).join('')}</tr>`).join('')}</tbody></table></section></div>`;
}
ACT['x-only'] = (el) => { statOnly = statOnly === el.dataset.id ? '' : el.dataset.id; draw(); };

const when = (t) => (t.search ? '<span class="state">Searching</span>' : freshOf(t) ? `<span class="due">${freshOf(t)}</span>` : t.pinned ? `<span class="n">${ic('pin')}</span>` : ago(dateOf(t.days)));
const topicRow = (t) => row({ icon: face(t.id, 26, 'side'), text: t.title, right: when(t), to: `explore?t=${t.id}`, cur: route.p.t === t.id, cls: 'tr2', data: `data-ctx="topic" data-id="${t.id}" data-k="tr-${t.id}"` });
PAGES.explore = {
  enter: (p) => {
    const t = tById(p.t); xEditNote = ''; editDossier = false; if (!t) return;
    if (!t.greeted) { t.greeted = true; const n = lastPortion(t), a = t.papers[0]?.id; if (PANE[t.id] === undefined && innerWidth > 1180) PANE[t.id] = { kind: 'paper', id: mainPaper(t) };
      if (freshOf(t)) t.turns.push({ k: 'brought', topic: t.id, n, t: `Мы остановились на [[${a}]]. С тех пор пришли новые статьи, начать советую с [[${mainPaper(t)}]].` });
      else t.turns.push({ k: 'say', done: true, t: `Мы остановились на [[${a}]]. ${t.dossier.found[0][0]}\n\nОсталось неясным: ${t.dossier.open[0][0].toLowerCase() + t.dossier.open[0].slice(1)}`, btns: [askBtn('Продолжить с этого', 'Что осталось неясным?', true), askBtn('Новые статьи', 'Дальше')] }); }
    setTimeout(() => { t.papers.forEach((x) => { x.isNew = false; }); draw(); }, 1600);
  },
  top: (p) => { const t = tById(p.t); return named2(crumb('explore', t ? [{ t: t.title }] : [])) + tmeta(t ? [t.search ? 'Searching' : `Last here ${inLine(t.days)}`] : []) + `<span class="sp"></span>${root.dataset.side === 'closed' ? `<button class="btn line sm" data-act="x-topics" aria-haspopup="menu">Topics${ic('chevron-down')}</button>` : ''}${demoBtn()}${!t && AG.turns.length ? '<button class="btn line sm" data-act="x-clean">Clean window</button>' : ''}`; },
  mid: () => { const q = topicQ.toLowerCase(), all = openTopics(), ts = all.filter((t) => t.title.toLowerCase().includes(q)), old = THEMES.filter((t) => t.archived);
    return lbl('Topics', all.length > 6 ? '' : `<span class="tnum">${all.length || ''}</span>`)
      + (all.length > 6 ? `<label class="sfield">${ic('search')}<input data-in="topicq" placeholder="Find a topic" aria-label="Find a topic"></label>` : '') + (ts.length ? list(ts.filter((t) => !quiet(t, all, q)).map(topicRow).join('')) + quietHTML(ts.filter((t) => quiet(t, all, q))) : `<div class="foot">${q ? 'No topic by that name.' : 'A topic appears here when the agent starts looking into something.'}</div>`)
      + (old.length ? lbl('Archived') + list(old.map(topicRow).join('')) : ''); },
  view: (p) => { const t = tById(p.t); return t ? topicView(t) : agentView(); },
  after: (p, isFresh) => { if (isFresh) { const k = $('#sheet > .view')?.dataset.k; if (!UI.scroll[k] && k !== 'ag-start') { const s = $('#sheet .thread'); if (s) s.scrollTop = s.scrollHeight; } } },
  key: (e) => {
    const a = convOf().turns.at(-1), free = !typing() || (document.activeElement?.id === 'ag-field' && !convOf().draft);
    if (a?.k === 'ask' && a.picked === undefined && free && a.opts[+e.key - 1]) { e.preventDefault(); pickOpt(a, +e.key - 1); return; }
    if (document.activeElement?.id === 'ag-field' && e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); ACT['ag-go'](); return; }
    if (e.key === 'Escape' && route.p.t && PANE[route.p.t]) ACT['x-pane-off']();
  },
};
/* with the side panel folded the topics are one click away */
ACT['x-topics'] = (el) => openPop(el, () => `<div class="tl">${PAGES.explore.mid()}</div>`, { key: 'topics', align: 'end', cls: 'w280', label: 'Topics' });
INPUT.topicq = (v) => { topicQ = v; draw(); };
ACT['x-clean'] = () => { const { turns, last, ghosts } = AG, ctx = CX.main; AG.turns = []; AG.last = ''; AG.ghosts = {}; delete CX.main;
  toast('Window is clean', 'ok', ['Undo', () => { AG.turns = [...turns, ...AG.turns]; AG.last ||= last; AG.ghosts = { ...ghosts, ...AG.ghosts }; if (ctx) CX.main = ctx; draw(); }]); draw(); };

/* the field at the foot of the panel writes to the same agent */
bottomCard = function () { // eslint-disable-line no-func-assign
  const t = THEMES.find((x) => x.search); if (route.s === 'explore') return '';
  return `<form class="bc" data-act="bc-find"><label class="bc-search">${face('nav', 22, 'bc', '', 'data-live')}<input placeholder="Ask Explore…" aria-label="Ask Explore" data-in="bc" value="${esc(bcQuery)}"><kbd>⏎</kbd></label>${t ? `<button type="button" class="bc-run" data-go="explore?t=${t.id}">${spin()}<span class="t">${esc(t.title)}</span><span class="n">${t.search.at + 1} of ${STEPS.length}</span>${ic('chevron-right')}</button>` : ''}</form>`;
};
ACT['bc-find'] = () => { const q = bcQuery.trim(); bcQuery = ''; const f = $('.bc-search input'); if (f) f.value = ''; go('explore'); if (q) setTimeout(() => send(AG, q), 60); };

/* ---------------------------------------------------------------- topic menu, papers, character */
function archive(t, c) { t.archived = true; const undo = () => { t.archived = false; }; if (route.p.t === t.id) go('explore'); if (c) push(c, { k: 'act', icon: 'archive', html: `Убрал «${esc(t.title)}» в архив`, undo }); else { toast('Topic archived', 'ok', ['Undo', () => { undo(); draw(); }]); draw(); } }
function topicMenu(anchor, id) {
  const t = tById(id);
  ACT['tm-pin'] = () => { t.pinned = !t.pinned; closePop(); }; ACT['tm-arch'] = () => { UI.pop = null; if (t.archived) { t.archived = false; draw(); } else archive(t); }; ACT['tm-week'] = () => { t.follow = t.follow ? '' : 'week'; draw(); };
  ACT['tm-del'] = () => { UI.pop = null; confirmBox({ title: `Delete «${t.title}»?`, text: 'The conversation and the dossier are deleted. Papers you added stay in Materials.', action: 'Delete topic', danger: true, run: () => { dropTopic(t); draw(); } }); };
  ACT['tm-name'] = () => { let v = t.title; INPUT['tm-name'] = (x) => { v = x; }; ACT['tm-save'] = () => { if (v.trim()) t.title = v.trim(); closeDialog(); }; UI.pop = null; openDialog('Rename topic', () => `<h3>Rename topic</h3><form data-act="tm-save"><label class="field wide"><input data-in="tm-name" data-focus value="${esc(t.title)}" aria-label="Topic name" maxlength="80"></label><div class="dlg-foot"><span class="sp"></span><button type="button" class="btn ghost" data-act="dlg-close">Cancel</button><button class="btn fill">Save</button></div></form>`, { cls: 'small' }); };
  openPop(anchor, () => mi('pin', t.pinned ? 'Unpin' : 'Pin', 'tm-pin') + mi('pencil', 'Rename…', 'tm-name') + mi('smile', 'Character…', 'x-face', `data-id="${t.id}"`).replace('<use href="#i-smile"/>', '<use href="#i-sparkles"/>')
    + (undecided(t).length ? mi('list-checks', 'Sort papers…', 'x-sort', `data-t="${t.id}"`, `<span class="n">${undecided(t).length}</span>`) : '') + `<div class="pop-r"><span>Watch for new papers<small>${t.follow ? `${EVERY[t.follow][0]}, next check ${EVERY[t.follow][1]}` : 'Once a week, can be changed'}</small></span>${sw(t.follow, 'tm-week', 'Watch for new papers')}</div>` + sepLine + mi('archive', t.archived ? 'Restore' : 'Archive', 'tm-arch') + miBad('trash-2', 'Delete…', 'tm-del'), { key: 'tm-' + id, align: 'end', cls: 'w280', label: 'Topic' });
}
ACT['x-more'] = (el) => topicMenu(el, el.dataset.id);
CTX.topic = (el, r) => topicMenu(r, el.dataset.id);
ACT['x-papers'] = (el) => { const t = convOf(); openPop(el, () => `<div class="pop-l">Papers of this topic</div><div class="pop-s">${t.papers.map((x) => mi(ADDED.has(x.id) ? 'check' : x.status === 'no' ? 'minus' : 'file-text', PAPERS[x.id].t, 'x-open', `data-t="${t.id}" data-id="${x.id}"`, `<span class="n">${PAPERS[x.id].y}</span>`)).join('')}</div>`, { key: 'papers', align: 'end', cls: 'w400', label: 'Papers' }); };
const MOODS = [['idle', 'At rest'], ['listen', 'Listening'], ['think', 'Thinking'], ['search', 'Searching'], ['happy', 'Brought papers'], ['ask', 'Asks you'], ['pack', 'Compacting'], ['lost', 'No connection'], ['sleep', 'Asleep']];
