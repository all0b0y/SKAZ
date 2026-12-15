// R054 src/js/lib.js · A3. Keep the recording destination on the clock.
import {ic,esc} from './core';
const ib = (icon, label, action) => `<button type="button" class="ib" data-act="${action}" aria-label="${label}" data-tip="${label}" data-tip-pos="below"${action === 'rec-opts' ? ' aria-haspopup="dialog"' : ''}>${ic(icon)}</button>`;
export const clock = sec => `${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}`;
export function rec(state, sec, folder) {
  if (state === 'idle') {return ib('mic', 'Record', 'rec-opts');}
  const pause = state === 'paused' ? ib('play', 'Resume', 'rec-pause') : ib('pause', 'Pause', 'rec-pause');
  return `<span class="t54-rec" role="group" aria-label="Recording">
    <i class="kb-recdot" aria-hidden="true"></i>
    <button type="button" class="tnum" data-act="rec-opts" aria-haspopup="dialog" aria-label="Save to ${esc(folder)}. Change folder" data-tip="Save to ${esc(folder)}. Change folder" data-tip-pos="below"><span class="rec-clock" role="timer" aria-live="off">${clock(sec)}</span></button>
    ${pause}${ib('square', 'Stop and save', 'rec-stop')}
  </span>`;
}

// R053 src/js/rec.js · destination and sound picker.
export function recordingOptions(state, folders, opts) {
  const D = {folders};
  const folderOf = () => D.folders.find((f) => f.id === opts.folder) || D.folders[0];
  const count = fid => D.folders.find(f=>f.id===fid)?.material_count ?? 0;
  function foldersHTML() {
    return `${D.folders.map((f) => `<button class="recp__f" role="radio" aria-checked="${f.id === opts.folder}" data-act="rec-folder" data-id="${esc(f.id)}">
        <i class="recp__radio" aria-hidden="true"></i><span class="t">${esc(f.name)}</span><small class="tnum">${count(f.id)}</small></button>`).join('')}
      <button class="recp__f recp__new" data-act="rec-newfolder">${ic('plus')}<span class="t">New folder…</span></button>`;
  }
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
