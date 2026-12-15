import { $, bar, cite, cmp, group, ic, ib, onMount, rail, rec, story, tabs, win } from './lib.js';
import { mount } from '../../port/zoo.js';
import { ORDER } from '../../port/species.js';
import { sourcePanel, srcList } from './c.js';

group('A', 'Окно', 'Рамка приложения: верхняя строка, левая полоса и светлая тема. Наверху остались только вкладки, поиск и запись.');
const strip = (t, r) => `<div class="sb-win bar"><div class="kb-app" data-motion="full" data-side="open">${bar(t, r)}</div></div>`;
story('A1', 'Окно целиком', 'draw', 'Главное окно, чат с открытым источником.',
  'Так выглядит экран с твоего скриншота после правок: вкладки во всю ширину, один источник вместо 23 плашек, панель справа с нормальными полями. «+ Material» убран: материал добавляется в разделе Materials, плюсом в поле сообщения, перетаскиванием файла или ⌘I. Если окно уже 1320 точек, список чатов слева складывается, пока открыт источник, чтобы ответу хватало места.',
  win({ h: 700, aside: sourcePanel(), main: `<div class="ch"><div class="ch-scroll"><div class="ch-col" style="padding-top:34px"><div class="msg msg--user" style="margin-top:0"><p class="q">Каких двух вещей нет ни в одной из одиннадцати систем?</p></div>
    <div class="th"><button type="button" class="th__sum"><span class="th__mark">${ic('check')}</span><span>Worked for 48 s</span><span class="dot-sep">·</span><span>6 steps</span>${ic('chevron-down', 'chev')}</button></div>
    <div class="kb-md"><p>Автор называет их «парными пустотами». Первая: ни одна система не проверяет результат отдельно от того, кто его сделал ${cite(1, 'p. 73')}. Вторая: нет общей памяти между запусками, и каждый сеанс начинается с нуля ${cite(1, 'p. 74')}.</p><p>В обзоре практик это связано с длиной задач: чем дольше агент работает, тем дороже обходятся обе пустоты ${cite(2)}.</p></div>
    ${srcList(false)}</div></div><div class="ch-dock">${cmp('Ask a follow-up')}</div></div>` }), true);
story('A2', 'Верхняя строка: много вкладок', 'draw', 'Над всем окном, ⌘1…⌘9 переключают.',
  'Здесь открыто двенадцать. Вкладки сжимаются поровну, как в браузере, но не уже 96 точек; текущая остаётся шире. Конец названия мягко уходит в бумагу, без многоточия. Что не влезло, лежит в «4 more». В окне 1280 точек с открытым списком чатов вкладкам доставалось 475 точек, стало 1074.',
  strip(tabs(['Harness: две пустоты', 'FSRS против SM-2', 'План к экзамену', 'Что измерял Эббингауз', 'Сон и консолидация', 'Карточки по главе 3', 'Чем плохо перечитывание', 'Обзор Cepeda 2006'], 1, 4), rec()), true);
story('A3', 'Запись', 'draw', 'Верхняя строка, справа. Папка и источник звука выбираются по нажатию на микрофон.',
  'В покое это один значок. Плашка со временем появляется только на время записи. Красная точка не мигает: идёт время, этого достаточно.',
  `<div class="sb-was"><span>Не записывает</span><div>${strip(tabs(['Лекция 4: конспект', 'План к экзамену']), rec())}</div><span>Идёт запись</span><div>${strip(tabs(['Лекция 4: конспект', 'План к экзамену']), rec('12:04'))}</div></div>`, true);
story('A4', 'Кнопка графа', 'ret', 'Левая полоса, четвёртая сверху, сразу под Wiki. Открывает экран G1.',
  'В новом интерфейсе графа нет совсем, хотя бэкенд его отдаёт (GET /kb/graph). Граф показывает связи вики и материалов, поэтому стоит рядом с ними. Вторая точка входа — кнопка на странице вики (G3).',
  `<div class="sb-win" style="--h:430px;max-width:330px"><div class="kb-app" data-motion="full" data-side="closed" style="--side-cur:0px;grid-template-rows:12px minmax(0,1fr)"><span></span><div class="kb-body">${rail('graph', 'graph')}<aside class="kb-side"></aside><main class="kb-main"></main></div></div></div>`);
story('A5', 'Светлая тема', 'draw', 'Все экраны. Тёмная тема не меняется.',
  'Серый шёл из двух мест. macOS подкладывает под окно нейтрально-серое стекло, а размытие и насыщенность, которые его согревали, убрали. И сама рамка была темнее бумаги почти на тон. Теперь рамка — та же бумага на полтона темнее, вторичные кнопки — тонкая линия вместо серой заливки, выделение в тексте — бледный синий.',
  `<div class="sb-sw">${[['Страница', '--kb-bg', '#fcfaf5', 'было #f7f5f0'], ['Рамка', '--kb-rail', '#f4f0e8', 'было #ebe9e3'], ['Заливка', '--kb-raise', '#f3eee5', 'было #ebe8e1'], ['Поле, меню', '--kb-over', '#fffdf9', 'было #fbfaf7'], ['Текст', '--kb-text', '#2d2a25', 'было #2b2a26'], ['Акцент', '--kb-accent', '#2e44bd', 'без изменений']].map(([n, v, hex, was], i) => `<div style="background:${hex};color:${i > 3 ? '#fcfaf5' : '#2d2a25'}"><b>${n}</b>${hex}<br><span style="opacity:.72">${was}</span></div>`).join('')}</div>
   <p class="sb-read" style="margin-top:16px">Ниже рамка поверх системного стекла. Цвет подложки #d4d4d6 взят примерно, настоящий зависит от обоев.</p>
   <div class="sb-sw" style="grid-template-columns:repeat(2,minmax(0,1fr));margin-top:8px;color:#2d2a25"><div style="background:color-mix(in oklab,#ebe9e3 62%,#d4d4d6)"><b>Сейчас</b>62% бумаги поверх серого</div><div style="background:color-mix(in oklab,#f4f0e8 90%,#d4d4d6)"><b>Стало</b>90% бумаги, подложка следует за темой SKAZ</div></div>
   <div style="display:flex;flex-wrap:wrap;gap:10px;align-items:center;margin-top:22px"><button type="button" class="btn fill">Add</button><button type="button" class="btn">New page</button><button type="button" class="btn ghost">Not now</button><button type="button" class="chip">${ic('book-open')}Desirable difficulties</button><span class="seg"><button type="button" aria-pressed="true">All</button><button type="button">Concepts</button></span><button type="button" class="switch" role="switch" aria-checked="true" aria-label="Switch"></button></div>`);

group('B', 'Главная', 'Звери улетают, когда никто ничего не делает, и возвращаются по одному, когда ты двигаешь мышью. Частота кадров не снижается никогда.');
story('B1', 'Звери', 'fix', 'Главная страница, новый чат.',
  'Семь вместо одиннадцати. Клетка 10 точек вместо 12, поэтому зверь меньше на экране, а клеток в нём столько же: рисунок не упростился. После шести секунд тишины они уходят за край по одному, потом цикл останавливается и холсты удаляются. Подвигай мышью — вернутся. Под окном видно, чего это стоит прямо сейчас.',
  `${win({ t: tabs(['New chat'], 0), h: 660, main: `<div class="hm" data-art="butterflies"><div class="h8-stage h8-zoo"></div><div class="hm-center" style="padding-bottom:0"><h1 class="hm-title"><span class="hm-ask">Ask your</span> <span class="hm-word">library</span></h1><div style="height:22px"></div>${cmp()}</div></div>` })}
   <div class="sb-read" id="zoo-read" lang="ru"></div>`, true);
onMount(() => {
  const hm = $('#B1 .hm'); let z = null, ctrl = null, prev = 0;
  const go = () => { ctrl?.abort(); ctrl = new AbortController(); prev = 0; z = mount(hm, { on: true, species: ORDER, size: 'm', count: 'some' }, matchMedia('(prefers-reduced-motion: reduce)').matches, ctrl.signal); window.zoo = z; };
  let began = false;
  new IntersectionObserver(([e]) => { if (e.isIntersecting && !began) { began = true; go(); } }).observe(hm);
  window.addEventListener('sb-theme', () => { if (began) {go();} });
  setInterval(() => {
    if (!z) {return;}
    const s = z.stats(), f = s.frames - prev; prev = s.frames;
    $('#zoo-read').innerHTML = `<span>На экране <b>${s.animals}</b></span><span>Кадров за секунду <b>${f}</b></span><span>Холсты <b>${(s.bytes / 1048576).toFixed(1)} МБ</b></span><span>${s.running ? (s.leaving ? 'улетают' : s.waiting ? 'возвращаются' : 'летают') : document.hasFocus() ? 'цикл остановлен' : 'окно не активно, цикл остановлен'}</span>`;
  }, 1000);
});
