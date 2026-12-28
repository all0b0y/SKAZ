import { isPageHidden } from '../shared/visibility';
// R053 js/onboard50.js. Only the educational examples use this static template.
// The right-hand settings, model catalogue and summary always read the live service.
import { $, $$, mark, esc, ic } from '../reference/core';
import { MSG } from './paperObjects';
import { allAgents, marks, names } from './providers';
const D = { agents:allAgents.map(id => ({name:names[id], mark:marks[id]})) };
export function example(kind, species) {
  const animals = () => species.filter(k => ['butterfly','moth','jelly','dragonfly','koi','crane'].includes(k));
  const demo = {
    ask: () => `<div class="o50d o50d--ask"><div class="o50d__msg"><span class="o50d__typed"></span><i class="o50d__caret"></i></div>
      <div class="o50d__hint">Type <kbd>@</kbd> to hand the agent a paper, a wiki page or a deck.</div></div>`,
    agent: () => `<div class="o50d o50d--agent"><div class="o50d__pk">${D.agents.map((a, k) => `<div class="o50d__row" data-k="${k}">${mark(a.mark)}<b>${esc(a.name)}</b><small>${k === 0 ? 'GPT-5.6 Luna' : k === 1 ? 'Sonnet 5.5' : k === 2 ? 'Hermes 5' : 'Qwen 3.5'}</small></div>`).join('')}<i class="o50d__hl"></i></div>
      <div class="o50d__hint">Under the message field: who answers, which model, how deep it thinks. Any chat can switch.</div></div>`,
    sources: () => `<div class="o50d o50d--src"><div class="o50d__drop"><span class="o50d__f" data-k="0">PDF</span><span class="o50d__f" data-k="1">Book</span><span class="o50d__f" data-k="2">Link</span>
      <div class="o50d__tile">${ic('folder-open')}<b>Memory research</b><span class="o50d__bar"><i></i></span><small>Reading · turning into wiki pages</small></div></div>
      <div class="o50d__hint">Drop papers, books, links or recordings. SKAZ reads them into a wiki of plain .md files.</div></div>`,
    study: () => `<div class="o50d o50d--study"><div class="o50d__week">${['Mon', 'Tue', 'Wed', 'Thu'].map((d, k) => `<span class="o50d__day">${k !== 1 && animals().length ? `<span data-perch="${animals()[k % animals().length]}" data-size="10" data-cell="4" data-seed="${k + 2}"></span>` : ''}<small>${d}</small></span>`).join('')}</div>
      <div class="o50d__card"><small>Question</small><b>What did Ebbinghaus actually measure?</b></div>
      <div class="o50d__hint">Cards come from what you read. A few minutes a day; rest days count too.</div></div>`,
    ready: () => `<div class="o50d o50d--ready">${animals().length ? `<div class="o50d__pets">${animals().slice(0, 3).map((k, j) => `<span data-perch="${k}" data-size="${15 - j * 2}" data-cell="5" data-seed="${j + 9}"></span>`).join('')}</div>` : ''}
      <div class="o50d__hint">Everything here can be changed later in Settings.</div></div>`,
  };
  return demo[kind]();
}
  export function finalDemo(k, box) {
    if (k === 'ask') {$('.o50d__typed', box).innerHTML = MSG.map(([t, c]) => (c ? `<mark class="m50-tok" data-type="material">${esc(t)}</mark>` : esc(t))).join('');}
    if (k === 'agent') { const hl = $('.o50d__hl', box), r = $('.o50d__row', box); if (hl && r) { hl.style.transform = `translateY(${r.offsetTop}px)`; hl.style.height = `${r.offsetHeight}px`; } }
    if (k === 'sources') { $('.o50d__bar i', box).style.width = '72%'; $$('.o50d__f', box).forEach((f) => f.classList.add('is-in')); }
  }

// Keep Paper's timers scoped to the current step. A hidden sheet schedules no work.
export function playDemo(step, host, full) {
  const O = { timers:[] };
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const stopDemos = () => { (O?.timers || []).forEach((t) => clearInterval(t)); if (O) {O.timers = [];} };
  function finish() {
    stopDemos();
    finalDemo(step, host);
    const caret = $('.o50d__caret',host);
    if (caret) {caret.style.animation = 'none';}
  }
  function startDemo(k, box) {
    finalDemo(k === 'ask' ? '' : k, box);
    if (k === 'ask') {
      const el = $('.o50d__typed', box);
      let n = 0;
      const full = MSG.map(([t]) => t).join('');
      O.timers.push(setInterval(() => {
        if (isPageHidden()) {return;}
        if (++n >= full.length) { finish(); return; }
        let left = Math.min(n, full.length), h = '';
        for (const [t, c] of MSG) { const part = t.slice(0, Math.max(0, left)); left -= t.length; if (!part) {break;} h += c && part.length === t.length ? `<mark class="m50-tok" data-type="material">${esc(part)}</mark>` : esc(part); }
        el.innerHTML = h;
      }, 70));
    }
    if (k === 'agent') {
      const rows = $$('.o50d__row', box), hl = $('.o50d__hl', box);
      let j = 0;
      const place = () => { const r = rows[j % 2]; hl.style.transform = `translateY(${r.offsetTop}px)`; hl.style.height = `${r.offsetHeight}px`; };
      place();
      O.timers.push(setInterval(() => { if (!isPageHidden()) { if (++j === 2) {finish();} else {place();} } }, 1600));
    }
    if (k === 'sources') {
      const fs = $$('.o50d__f', box), bar = $('.o50d__bar i', box);
      let t = 0;
      const tick = () => {
        fs.forEach((f, n) => f.classList.toggle('is-in', t > n));
        bar.style.width = `${Math.min(96, Math.max(0, (t - 3) * 18))}%`;
        if (++t >= 8) {finish();}
      };
      fs.forEach((f) => f.classList.remove('is-in'));
      tick();
      O.timers.push(setInterval(() => { if (!isPageHidden()) {tick();} }, 650));
    }
  }


  function update() {
    stopDemos();
    if (isPageHidden() || reduced.matches || !full) {finish();}
    else {startDemo(step, host);}
  }
  update();
  document.addEventListener('paper-visibility', update);
  reduced.addEventListener('change', update);
  return () => {
    stopDemos();
    document.removeEventListener('paper-visibility', update);
    reduced.removeEventListener('change', update);
  };
}
