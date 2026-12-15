import WORKER from 'graph-worker';
import { graphView } from '../../port/graph/graphView.ts';
import { make } from './bigwiki.js';
import { $, $$, esc, group, ic, ib, onMount, story, tabs, win } from './lib.js';

/* [page, links…]; notes start with * */
const N = [['Кривая забывания', 'Интервальный эффект', 'Сбережение', 'Консолидация', '*Über das Gedächtnis', '*Murre и Dros, 2015'], ['Интервальный эффект', 'Желательные трудности', 'Интервалы повторения', '*Cepeda и др., 2006', '*Лекция 4'], ['Эффект проверки', 'Желательные трудности', 'Иллюзия знания', 'Извлечение', '*Roediger и Karpicke, 2006', '*Make It Stick'],
  ['Желательные трудности', 'Чередование', '*Make It Stick'], ['Иллюзия знания', 'Метапознание', 'Перечитывание', '*Make It Stick'], ['Интервалы повторения', 'SM-2', 'FSRS', 'Коробка Лейтнера'], ['SM-2', 'Фактор лёгкости', '*Wozniak, 1990', 'FSRS'], ['FSRS', 'Стабильность', 'Трудность карточки', 'Вероятность вспомнить', '*Заметки FSRS'],
  ['Стабильность', 'Вероятность вспомнить', 'Кривая забывания'], ['Консолидация', 'Сон', 'Гиппокамп', '*Лекция 4'], ['Сон', 'Медленный сон', '*Сон и память, обзор'], ['Гиппокамп', 'Эпизодическая память'], ['Извлечение', 'Подсказки', 'Рабочая память'], ['Рабочая память', 'Когнитивная нагрузка', 'Внимание', '*Sweller, 1988'],
  ['Когнитивная нагрузка', 'Разобранные примеры', '*Sweller, 1988'], ['Внимание', 'Многозадачность'], ['Метапознание', 'Калибровка', 'План занятий'], ['Чередование', '*Make It Stick'], ['Эпизодическая память', 'Семантическая память'], ['Сбережение', '*Über das Gedächtnis'], ['Перечитывание', '*Roediger и Karpicke, 2006'],
  ['План занятий', 'Интервалы повторения', '*План к экзамену'], ['Агентные системы', 'Проверка результата', 'Память между запусками', '*Harness Engineering'], ['Память между запусками', '*Harness Engineering', 'Журнал решений'], ['Проверка результата', '*Harness Engineering']];
const DESC = { 'Кривая забывания': 'Как быстро теряется выученное, если его не повторять. Быстро в первые часы, потом всё медленнее.', FSRS: 'Алгоритм повторения, который подбирает интервалы по твоей истории ответов.' };
/* the answer of GET /kb/graph: pages of the wiki only, starred ones are notes */
const wiki = () => {
  const ids = new Map(), nodes = [], edges = [], page = (t) => { const note = t[0] === '*', k = note ? t.slice(1) : t; if (!ids.has(k)) { ids.set(k, k); nodes.push({ id: k, kind: note ? 'note' : 'concept', title: k, folder_ids: ['f1'], degree: 0, hub: false }); } return k; };
  for (const [a, ...bs] of N) { const p = page(a); for (const b of bs) { const q = page(b); if (!edges.some((e) => (e.source === p && e.target === q) || (e.source === q && e.target === p))) {edges.push({ source: p, target: q, kind: 'link', cross_folder: false, page_id: p, block_id: null });} } }
  return { nodes, edges };
};
const only = (g, keep) => { const has = new Set(g.nodes.filter(keep).map((n) => n.id)); return { nodes: g.nodes.filter((n) => has.has(n.id)), edges: g.edges.filter((e) => has.has(e.source) && has.has(e.target)) }; };
const worker = () => new Worker(URL.createObjectURL(new Blob([WORKER], { type: 'text/javascript' })));
const inkOf = (cv) => () => { const s = document.createElement('i'); cv.parentElement.append(s); const c = (v) => { s.style.color = v; return getComputedStyle(s).color; }; const out = { text: c('var(--kb-text)'), muted: c('var(--kb-muted)'), soft: c('color-mix(in srgb, var(--kb-muted) 48%, var(--kb-bg))'), paper: c('var(--kb-bg)'), accent: c('var(--kb-accent)') }; s.remove(); return out; };
/* colours are read once per theme, not per frame */
const look = (cv) => { let ink = null; const read = inkOf(cv); window.addEventListener('sb-theme', () => { ink = null; }); return () => (ink ||= read()); };
const card = (sim, n) => { const near = [...sim.adj.get(n.id)].map((id) => sim.byId.get(id)).sort((a, b) => b.links - a.links), note = n.node.kind !== 'concept';
  return `<div class="as-head"><span class="where">${note ? 'Note' : 'Concept'} · ${n.links} links</span>${ib('x', 'Close', 'sm')}</div><div class="g54-card"><h2>${esc(n.node.title)}</h2><p>${DESC[n.id] || 'Страница вики. Ниже страницы, с которыми она связана, и её источники.'}</p>${[['Concepts', false], ['Notes', true]].map(([t, x]) => { const l = near.filter((q) => (q.node.kind !== 'concept') === x); return l.length ? `<h3>${t}</h3>${l.slice(0, 8).map((q) => `<button type="button" class="g54-ln" data-g="${esc(q.id)}"><i class="${x ? 'm' : ''}"></i><span class="t">${esc(q.node.title)}</span><small>${q.links}</small></button>`).join('')}${l.length > 8 ? `<button type="button" class="b54-more">${l.length - 8} more</button>` : ''}` : ''; }).join('')}</div><div class="s54-foot"><button type="button" class="btn fill sm">Open page</button><button type="button" class="btn ghost sm">Ask about this</button></div>`; };
group('G', 'Граф', 'Карта страниц вики. Закрашенный круг — понятие, пустой — заметка или обзор. Чем больше связей, тем круг крупнее. Раскладка взята из старого приложения, отрисовка дописана, чтобы тянуть тысячи страниц.');
const screen = (id) => win({ cur: 'graph', t: tabs(['Harness: две пустоты', 'FSRS против SM-2', 'План к экзамену'], -1), h: id === 'g2' ? 620 : 720, aside: '<span></span>', main: `<div class="g54"><div class="g54-top"><h1>Graph</h1><label class="field" style="width:210px;height:32px">${ic('search')}<input placeholder="Find a page" aria-label="Find a page" data-gq></label><span class="seg"><button type="button" aria-pressed="true" data-gf="all">All</button><button type="button" data-gf="c">Concepts</button></span><button type="button" class="chip">${ic('folder')}All folders${ic('chevron-down')}</button></div><div class="g54-c"><canvas id="${id}"></canvas><div class="g54-leg"><span><i></i>Concept</span><span><i class="m"></i>Note</span></div><div class="g54-z">${ib('minus', 'Zoom out', 'sm')}${ib('plus', 'Zoom in', 'sm')}${ib('maximize-2', 'Fit', 'sm')}</div></div></div>` });
story('G1', 'Экран графа', 'ret', 'Кнопка Graph в левой полосе (A4).',
  'Наведи на круг — останутся только его соседи. Тащи, чтобы двигать; ⌘ и колесо или кнопки внизу меняют масштаб. Раскладка считается один раз, потом граф стоит: в покое он не тратит ни одного кадра.', screen('g1'), true);
story('G2', 'Выбранная страница', 'ret', 'Тот же экран после нажатия на круг.',
  'Справа карточка: что это, с чем связано, открыть или спросить. Подписи соседей смотрят наружу и не налезают друг на друга. Крестик возвращает весь граф.', screen('g2'), true);
story('G3', 'Связи вокруг страницы', 'ret', 'Страница вики, справа в панели Connections. Кнопка «Open in graph» ведёт на G1.',
  'Только соседи одной страницы. Видно, на чём она держится, и можно перейти к соседней.',
  `<div class="sb-aside" style="height:auto"><div class="as-head"><span class="where">Connections</span><button type="button" class="btn ghost sm">Open in graph</button>${ib('x', 'Close', 'sm')}</div><div class="g54-card" style="padding-top:6px"><div class="g54-mini"><canvas id="g3"></canvas></div><h3>Links here</h3>${['Консолидация', 'Интервальный эффект', 'Стабильность'].map((x) => `<button type="button" class="g54-ln"><i></i><span class="t">${x}</span></button>`).join('')}</div></div>`);
story('G4', 'Большая вики: 5 000 страниц', 'ret', 'Тот же экран, когда страниц тысячи.',
  'Страницы здесь придуманы, чтобы проверить скорость. Пока граф складывается, виден рой точек, окно при этом свободно. Потом весь граф становится одной готовой картинкой: наведение, сдвиг и масштаб не зависят от числа страниц. Тёмные круги — самые связанные страницы, подписи появляются по мере приближения. При следующем открытии раскладка берётся готовой.',
  screen('g4') + '<div class="sb-read" id="g4-read" lang="ru"></div>', true);
story('G5', 'Пустой граф', 'ret', 'Экран графа, пока в вики меньше трёх страниц.', 'Говорит, откуда берутся связи, и ведёт туда.',
  `<div class="sb-box"><h4 style="font:700 19px/1.3 var(--kb-font-display)">Nothing to connect yet</h4><p style="margin:6px 0 14px;color:var(--kb-muted-strong);font-size:14.5px">The graph draws itself from your wiki. Add a few materials and SKAZ will link the concepts they share.</p><button type="button" class="btn fill sm">Add materials</button></div>`);
const observed = (cv, fn) => new IntersectionObserver(([e], o) => { if (e.isIntersecting) { o.disconnect(); fn(); } }, { rootMargin: '200px' }).observe(cv);
export const views = window.sbGraphs = {};
function wire(id, data, first) {
  const cv = $(`#${id}`), app = cv.closest('.kb-app'), sheet = $('.kb-aside__sheet', app), ink = look(cv), places = {}; let v, kind = 'all';
  const pick = (key) => { app.dataset.aside = key ? 'open' : 'closed'; if (key) {sheet.innerHTML = card(v.sim, v.sim.byId.get(key));} };
  const choose = (key) => { v.select(key); pick(key); };
  const boot = () => { v?.dispose(); const began = performance.now(); v = views[id] = graphView(cv, kind === 'c' ? only(data, (n) => n.kind === 'concept') : data, { ink, worker, places: places[kind], reduced: matchMedia('(prefers-reduced-motion: reduce)').matches, onSelect: pick, onRest: (p) => { places[kind] = p; v.took ||= performance.now() - began; } }); };
  boot(); if (first) {choose(first);}
  window.addEventListener('sb-theme', () => v.repaint());
  sheet.onclick = (e) => { const x = e.target.closest('[data-g]'); if (x) {choose(x.dataset.g);} else if (e.target.closest('[aria-label="Close"]')) {choose(null);} };
  const [out, into, fit] = $$('.g54-z button', app); out.onclick = () => v.zoom(.8); into.onclick = () => v.zoom(1.25); fit.onclick = () => v.fit();
  $('[data-gq]', app).oninput = (e) => { const q = e.target.value.trim().toLowerCase(); choose((q && v.sim.order.find((n) => n.node.title.toLowerCase().includes(q))?.id) || null); };
  $$('[data-gf]', app).forEach((b) => { b.onclick = () => { $$('[data-gf]', app).forEach((x) => x.setAttribute('aria-pressed', x === b)); kind = b.dataset.gf; pick(null); boot(); }; });
}
onMount(() => {
  observed($('#g1'), () => wire('g1', wiki()));
  observed($('#g2'), () => wire('g2', wiki(), 'Кривая забывания'));
  observed($('#g3'), () => {
    const all = wiki(), me = 'Кривая забывания', near = new Set([me, ...all.edges.flatMap((e) => (e.source === me ? [e.target] : e.target === me ? [e.source] : []))]), places = new Map([...near].map((k, i) => { const a = (i - 1) / (near.size - 1) * Math.PI * 2 - Math.PI / 2; return [k, i ? { x: Math.cos(a) * 122, y: Math.sin(a) * 74 } : { x: 0, y: 0 }]; }));
    const cv = $('#g3'); const v = graphView(cv, only(all, (n) => near.has(n.id)), { ink: look(cv), places, worker, margin: 26 }); window.addEventListener('sb-theme', () => v.repaint());
  });
  observed($('#g4'), () => {
    const data = make(5000); wire('g4', data); let was = 0; const ru = (n) => Math.round(n).toLocaleString('ru');
    setInterval(() => { const v = views.g4, f = v.stats.frames - was; was = v.stats.frames; $('#g4-read').innerHTML = `<span>Страниц <b>${ru(v.sim.nodes.length)}</b></span><span>Связей <b>${ru(v.sim.edges.length)}</b></span><span>${v.took ? `Раскладка в фоне <b>${(v.took / 1000).toFixed(1)} с</b>` : v.sim.settled ? 'Раскладка готова' : 'Складывается в фоне'}</span><span>Кадров за секунду <b>${Math.max(0, f)}</b></span><span>Последний кадр <b>${v.stats.last.toFixed(1)} мс</b></span><span>Картинки <b>${(v.bytes / 1048576).toFixed(0)} МБ</b></span>`; }, 1000);
  });
});
