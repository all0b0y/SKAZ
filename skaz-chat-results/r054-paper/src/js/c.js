import { $, $$, cite, dial, group, ic, ib, mark, onMount, own, story, ICON } from './lib.js';

const HE = 'Harness Engineering – Anatomy, Architecture, and Evolution of Coding Agents – A Source-Code Study of Eleven Systems';
const SRC = [
  { t: HE, by: '2026', pages: [12, 14, 22, 31, 47, 52, 58, 73, 74, 81, 96] },
  { t: 'Long-horizon agents: a field report', by: 'Web page · example.org', pages: [] },
  { t: 'Лекция 4 · Как агенты помнят', by: 'Recording · 18 Nov', pages: ['12:40', '31:05'] },
];
export const srcList = (open, gone = false) => `<div class="s54" data-open="${open}"><button type="button" class="s54-sum" aria-expanded="${open}">${ic('book-open')}${SRC.length} sources${ic('chevron-down', 'chev')}</button>
  <ol class="s54-l">${SRC.map((s, i) => `<li class="s54-i${gone && i === 1 ? ' is-gone' : ''}"><b>${i + 1}</b><div><button type="button" class="s54-t" title="${s.t}">${s.t}</button><div class="s54-m"><span>${gone && i === 1 ? 'Removed from your library on 12 Dec' : s.by}</span>${s.pages.slice(0, 8).map((p) => `<button type="button">${typeof p === 'number' ? 'p. ' : ''}${p}</button>`).join('')}${s.pages.length > 8 ? `<button type="button">+${s.pages.length - 8}</button>` : ''}</div></div></li>`).join('')}</ol></div>`;
const TXT = {
  73: ['The closing chapter returns to what the eleven systems leave out.', '<mark>The twin absences are real: no system checks a result apart from the part that produced it, and none keeps a memory that outlives a run.</mark>', 'Both were listed as future work in the projects that mention them at all.'],
  74: ['The second absence shows up on the first day of use.', '<mark>Each session starts from the same empty state</mark>, so a correction made on Monday is made again on Tuesday.'],
};
export const sourcePanel = (pg = 73) => `<div class="as-head"><span class="where">Source 1 of 3</span>${ib('chevron-left', 'Previous source', 'sm')}${ib('chevron-right', 'Next source', 'sm')}${ib('x', 'Close', 'sm')}</div>
  <div class="s54-p"><h2 title="${HE}">${HE}</h2><p class="s54-p__by">2026 · cited on 11 pages</p>
  <div class="s54-pages" role="tablist" aria-label="Cited pages">${SRC[0].pages.map((p) => `<button type="button" data-pg="${p}" ${p === pg ? 'aria-current="true"' : ''}>${p}</button>`).join('')}</div>
  <div class="s54-txt"><span class="pg-n">Page ${pg}</span>${(TXT[pg] || ['On this page the author compares how the systems split work between one agent and several.', '<mark>The passage the answer relies on is highlighted the same way on every page.</mark>']).map((x) => `<p>${x}</p>`).join('')}</div></div>
  <div class="s54-foot"><button type="button" class="btn fill sm">Open at page ${pg}</button><button type="button" class="btn ghost sm">Ask about this</button><span class="sp"></span>${ib('copy', 'Copy quote', 'sm')}</div>`;
const wire = () => document.addEventListener('click', (e) => {
  const s = e.target.closest('.s54-sum'); if (s) { const b = s.parentElement, o = b.dataset.open !== 'true'; b.dataset.open = o; s.setAttribute('aria-expanded', o); }
  const p = e.target.closest('[data-pg]'); if (p) { const box = p.closest('.kb-aside__sheet, .sb-aside'); box.innerHTML = sourcePanel(+p.dataset.pg); }
});
onMount(wire);

const line = (lead, label, time, tail = '', chev = true) => `<div class="th"><button type="button" class="th__sum w54">${lead}<span class="th__label">${label}</span>${time ? `<span class="dot-sep">·</span><span class="th__time tnum" ${time === true ? 'data-clock="0:00"' : ''}>${time === true ? '' : time}</span>` : ''}${tail}${chev ? ic('chevron-down', 'chev') : ''}</button></div>`;
group('C', 'Ход работы', 'Ничего не мигает. Пока агент работает, раз в секунду сдвигается стрелка и меняется время, больше на экране не меняется ничего.');
story('C1', 'Строка «что делает агент»', 'fix', 'Над ответом, на месте нынешней пульсирующей точки.',
  'Сейчас эта кнопка моргает по двум причинам: точка рисуется 5 раз в секунду, а надпись между шагами каждый раз сбрасывается на «Working». Теперь вместо точки маленький циферблат, а надпись держится не меньше 1,2 с и до нового шага остаётся прежней.',
  [line(dial(), 'Starting Codex', true, '', false), line(dial(), 'Reading «Harness Engineering», pages 70–81', true), line(ICON.wait, 'Waiting for your answer', '', '', false), line(`<span class="th__mark">${ic('check')}</span>`, 'Worked for 48 s', '6 steps'), line(`<span class="th__mark">${ic('square')}</span>`, 'Stopped after 12 s', '2 steps'), line(`<span class="th__mark">${ic('x')}</span>`, 'Worked for 31 s', '5 steps', '<span class="dot-sep">·</span><span class="th__err">1 failed</span>')].join(''));
story('C2', 'Появление ответа', 'fix', 'Текст ответа, пока агент пишет.',
  'Слова добавляются порциями, курсор стоит ровно и не мигает. Нажми кнопку, чтобы посмотреть ещё раз.',
  `<div class="kb-md is-streaming" id="c2" style="min-height:112px"></div><button type="button" class="btn sm" id="c2b" lang="ru">Показать ещё раз</button>`);
onMount(() => {
  const t = 'За первый час забывается больше половины выученного, за сутки — около двух третей. Дальше кривая почти ложится: между шестым днём и концом месяца теряется всего несколько процентов. Поэтому первое повторение ставят рано, а следующие — всё реже.'.split(' ');
  let id = 0; const box = $('#c2');
  const run = () => { clearInterval(id); let i = 0; box.className = 'kb-md is-streaming'; box.textContent = ''; id = setInterval(() => { i += 2; box.textContent = t.slice(0, i).join(' '); if (i >= t.length) { clearInterval(id); box.className = 'kb-md'; } }, 90); };
  $('#c2b').onclick = run; new IntersectionObserver(([e], o) => { if (e.isIntersecting) { o.disconnect(); run(); } }).observe(box);
});
story('C3', 'Отклик от нажатия до первого слова', 'draw', 'Чат сразу после отправки сообщения.',
  'Даже когда агент думает долго, экран отвечает сразу и честно говорит, чего ждёт. Время слева — цель для спецификации, не замер.',
  `<dl class="w54-lat"><dt>до 0,05 с</dt><dd>Сообщение уже в чате, поле пустое, кнопка стала «Stop»</dd><dt>до 0,1 с</dt><dd>${line(dial(), 'Sending', '', '', false)}</dd><dt>до 0,5 с</dt><dd>${line(dial(), 'Starting Codex', true, '', false)}</dd><dt>ход принят</dt><dd>${line(dial(), 'Searching your library for «twin absences»', true, '', false)}</dd><dt>больше 10 с</dt><dd>${line(dial(), 'Codex hasn’t answered yet', true, '', false)}<button type="button" class="btn ghost sm">Stop</button></dd><dt>первое слово</dt><dd><span class="kb-md is-streaming" style="margin:0">Автор называет их</span></dd></dl>`);
story('C4', 'Знаки в списке чатов', 'fix', 'Боковая панель чатов и страница All chats.',
  'Тот же циферблат работает, синяя точка ждёт тебя, новый ответ виден по жирному названию. Движется только стрелка, раз в секунду.',
  `<div style="max-width:300px">${[['Harness: две пустоты', dial('sm'), 'Working', 0], ['План к экзамену', '<span class="w54-wait" style="width:16px;height:16px"><i></i></span>', 'Needs you', 0], ['FSRS против SM-2', ic('message-circle'), 'New answer', 1], ['Что измерял Эббингауз', ic('message-circle'), '2 h', 0]].map(([t, m, n, b]) => `<button type="button" class="sd-row">${m}<span class="t" ${b ? 'style="font-weight:660;color:var(--kb-text)"' : ''}>${t}</span><span class="n">${n}</span></button>`).join('')}</div>`);

group('D', 'Источники', 'Один документ — один номер. Страницы живут внутри него, а не отдельными плашками.');
story('D1', 'Сноски и список под ответом', 'draw', 'Под каждым ответом, вместо 23 плашек с одним и тем же названием.',
  'В тексте номер документа и страница. Под ответом одна строка «3 sources», по нажатию — список: название в одну строку, ниже страницы, каждая открывает своё место.',
  `<div class="kb-md"><p>Первая пустота: результат не проверяет никто, кроме того, кто его сделал ${cite(1, 'p. 73')}. Вторая: нет памяти между запусками ${cite(1, 'p. 74')}${cite(3, '12:40')}. С ростом длины задач обе дорожают ${cite(2)}.</p></div>${srcList(true)}`);
story('D2', 'Панель источника', 'draw', 'Справа от чата, по нажатию на сноску или страницу в списке.',
  'Заголовок — название документа, а не огромная цитата. Под ним цитируемые страницы, между ними можно ходить. Цитата выделена бледным синим прямо в тексте. Нынешний ядовито-жёлтый — это стандартный цвет браузера: для выделения в панели не написали стиль.',
  `<div class="sb-two"><div><h5 lang="ru">Обычная страница</h5><div class="sb-aside">${sourcePanel()}</div></div><div><h5 lang="ru">Если текст страницы распознан плохо</h5><div class="sb-aside"><div class="as-head"><span class="where">Source 1 of 3</span>${ib('x', 'Close', 'sm')}</div><div class="s54-p"><h2>${HE}</h2><p class="s54-p__by">2026 · page 73</p><p class="s54-raw" style="margin-top:14px">The text of this page was read without spaces, so the page itself is shown.</p><div class="b54-pgf"><div class="crop"><p><b>7 What is missing</b></p><p>The closing chapter returns to what the eleven systems leave out, and to why it matters once a task takes hours.</p><p><u>The twin absences are real: no system checks a result apart from the part that produced it.</u></p><p>Both were listed as future work in the projects that mention them at all.</p></div></div></div><div class="s54-foot"><button type="button" class="btn fill sm">Open at page 73</button><button type="button" class="btn ghost sm">Read the page again</button></div></div></div></div>`);
story('D3', 'Особые случаи', 'draw', 'Сноски внутри ответа и блоков.',
  'Источник удалён, источника нет вовсе, ссылка на страницу вики.',
  `<div class="kb-md"><p>Обычная сноска ${cite(1, 'p. 73')}, материал удалён из библиотеки <span class="kb-cite is-gone" title="Removed from your library">2</span>, агент говорит от себя ${own}, страница вики <button type="button" class="kb-cite">${ic('book-open')}</button>.</p></div>${srcList(true, true)}`);
