// R053 src/js/rec.js. Replace sample sound with levels of the active stream.
import {ic,esc} from './core';
const idleDots = () => `<span class="rec-wave" aria-hidden="true">${Array.from({ length: 5 }, (_, i) => `<i style="--k:${i}"></i>`).join('')}</span>`;
export function recording(state,sec,folders,opts) {
  const D = {folders};
  const folderOf = () => D.folders.find((f) => f.id === opts.folder) || D.folders[0];
  const toBtn = (cls = 'rec-to') => `<button class="${cls}" data-act="rec-opts" aria-haspopup="dialog" aria-label="Save to ${esc(folderOf().name)}. Change folder" data-tip="Recordings go to this folder" data-tip-pos="below"><span class="t">${esc(folderOf().name)}</span>${ic('chevron-down')}</button>`;
  const COLS = 13, ROWS = 4;
  const clock = () => `${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}`;

  function html() {
    if (state === 'idle') {
      return `<button class="rec-go" data-act="rec-start" aria-label="Start recording">${idleDots()}<span>Record</span></button>
        ${toBtn('rec-opt')}`;
    }
    return `<span class="rec-live" role="group" aria-label="Recording">
        <i class="rec-dot" aria-hidden="true"></i>
        <canvas class="rec-meter" width="${COLS * 5}" height="${ROWS * 5}" aria-hidden="true"></canvas>
        <span class="rec-clock tnum" role="timer" aria-live="off">${clock()}</span>
        ${toBtn()}
        <button class="rec-ib" data-act="rec-pause" aria-label="${state === 'paused' ? 'Resume' : 'Pause'}" data-tip="${state === 'paused' ? 'Resume' : 'Pause'}" data-tip-pos="below">${ic(state === 'paused' ? 'play' : 'pause')}</button>
        <button class="rec-ib rec-stop" data-act="rec-stop" aria-label="Stop and save" data-tip="Stop and save" data-tip-pos="below">${ic('square')}</button>
      </span>`;
  }
  const count = fid => D.folders.find(f=>f.id===fid)?.material_count ?? 0;
  function foldersHTML() {
    return `${D.folders.map((f) => `<button class="recp__f" role="radio" aria-checked="${f.id === opts.folder}" data-act="rec-folder" data-id="${esc(f.id)}">
        <i class="recp__radio" aria-hidden="true"></i><span class="t">${esc(f.name)}</span><small class="tnum">${count(f.id)}</small></button>`).join('')}
      <button class="recp__f recp__new" data-act="rec-newfolder">${ic('plus')}<span class="t">New folder…</span></button>`;
  }
  function recpHTML() {
    const live = state !== 'idle';
    return `<div class="recp">
      <div class="pop__sec">${live ? 'This recording goes to' : 'Save recordings to'}</div>
      <div class="recp__folders" role="radiogroup" aria-label="Folder">${foldersHTML()}</div>
      ${live ? '' : `<div class="pop__sec">Sound</div>
      <div class="recp__row" role="button" tabindex="0" data-act="rec-mic">${ic('mic')}<span class="t">Microphone<small>${esc(opts.mic)}</small></span>${ic('chevron-down')}</div>
      <div class="recp__row">${ic('volume-2')}<span class="t">Computer audio<small>Zoom, videos, lectures in the browser</small></span>
        <button class="switch" role="switch" data-act="rec-sys" aria-checked="${opts.system}" aria-label="Computer audio"></button></div>
      <div class="recp__row">${ic('globe')}<span class="t">Live translation<small>Off — the transcript stays in the spoken language</small></span></div>
      <div class="recp__row">${ic('audio-lines')}<span class="t">Speech language<small>${esc(opts.lang)}</small></span></div>
      <div class="recp__foot"><span>Into <b class="recp__into">${esc(folderOf().name)}</b></span><button class="btn fill sm" data-act="rec-start">${ic('mic')}Record</button></div>`}
    </div>`;
  }
  return {html, recpHTML, clock};
}
const COLS = 13, ROWS = 4;
  export function draw(host,levels,samples) {
    const cv = host?.querySelector('.rec-meter');
    if (!cv) {return;}
    const ctx = cv.getContext('2d');
    const on = getComputedStyle(cv).color;
    ctx.clearRect(0, 0, cv.width, cv.height);
    for (let c = 0; c < COLS; c++) {
      const target = samples[c] || 0;
      levels[c] = (levels[c] ?? 0) * 0.7 + target * 0.3;
      const lit = Math.round(levels[c] * ROWS);
      for (let r = 0; r < ROWS; r++) {
        const fromBottom = ROWS - 1 - r;
        ctx.globalAlpha = fromBottom < lit ? 1 : 0.22;
        ctx.fillStyle = on;
        ctx.beginPath();
        ctx.arc(c * 5 + 2.5, r * 5 + 2.5, 1.35, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    ctx.globalAlpha = 1;
  }
