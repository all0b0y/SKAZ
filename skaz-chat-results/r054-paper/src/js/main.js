import './a.js'; import './c.js'; import './e.js'; import './g.js'; import './h.js'; import './i.js'; import './j.js';
import { $, $$, mountAll, page } from './lib.js';
const p = page();
$('#sb').innerHTML = `<aside class="sb-toc"><h1>SKAZ, раунд 12</h1><nav>${p.toc}</nav><div class="th"><button type="button" data-th="light">Светлая</button><button type="button" data-th="dark">Тёмная</button></div></aside>
<main class="sb-main"><div class="sb-intro"><p>Здесь то, что нужно поменять в SKAZ после версии от 15 декабря. У каждой вещи один вариант, выбирать ничего не надо. Под названием написано, где она стоит в приложении и что с ней: исправлена, перерисована, новая или была в старой версии и пропала.</p><p>Номера те же, что в спецификации: A1, B1 и так далее. Почти всё можно нажимать. Тексты и страницы в примерах демонстрационные.</p></div>${p.main}</main>`;
const theme = (t) => { document.documentElement.dataset.theme = t; $$('[data-th]').forEach((b) => b.setAttribute('aria-pressed', b.dataset.th === t)); window.dispatchEvent(new Event('sb-theme')); };
$$('[data-th]').forEach((b) => { b.onclick = () => theme(b.dataset.th); });
mountAll();
theme(new URLSearchParams(location.search).get('theme') === 'dark' ? 'dark' : 'light');
/* one tick a second for every clock and dial on the page */
const t0 = Date.now(), base = new Map();
const tick = () => { const s = Math.floor((Date.now() - t0) / 1000); document.documentElement.style.setProperty('--s', s); for (const el of $$('[data-clock]')) { if (!base.has(el)) { const [m, x] = el.dataset.clock.split(':').map(Number); base.set(el, m * 60 + x); } const v = base.get(el) + s; el.textContent = `${Math.floor(v / 60)}:${String(v % 60).padStart(2, '0')}`; } };
tick(); setInterval(tick, 1000);
if (location.hash) {requestAnimationFrame(() => document.getElementById(location.hash.slice(1))?.scrollIntoView());}
