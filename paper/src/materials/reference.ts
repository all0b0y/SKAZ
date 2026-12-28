// R053 HTML source. Keep the original fragment renderers, not the demo
// collections, timers or action registry. React owns the interactive roots.
// External strings always pass through the reference's esc() before insertion.
import type { PointerEvent } from 'react';
import { MAT_KIND, esc, ic, matStatus } from '../reference/core';
import type { Material, Issue } from './catalog';
import { label } from './labels';
import { isElement } from '../shared/dom';

// src/js/mat50.js, intake.js and screens.js
export const KINDS = [['all', 'All'], ['pdf', 'PDF'], ['book', 'Books'], ['slides','Presentations'],
  ['docx','DOCX'], ['image','Images'], ['recording','Recordings'], ['web', 'Web'], ['note', 'Notes']] as const;
export const SORTS = [['added', 'Recently added'], ['title', 'Title'], ['date','Publication date'], ['cited', 'Most cited in the wiki']] as const;
export const TONE = { pdf: 'a', book: 'b', web: 'c', media: 'd', note: 'e' } as const;
function tone(kind: string) {
  return kind === 'book' || kind === 'web' || kind === 'media' || kind === 'note' ? TONE[kind] : TONE.pdf;
}
export const TAG = { video: 'Video', slides: 'Slides', image: 'Photo', pdf: 'PDF', docx: 'DOCX', link: 'Link', page: 'Page', text: 'Text', audio: 'Audio' } as const;
export const statuses = [
  ['processing','Processing','loader-circle'],
  ['failed','Import failed','circle-x'],
  ['paused','Wiki paused','pause'],
  ['interrupted','Wiki interrupted','triangle-alert'],
  ['ingest_failed','Wiki failed','circle-x'],
  ['changed','Source changed','refresh-cw'],
  ['ocr','Incomplete text','file-text'],
] as const;
export function issueLabel(row: {issue?: Issue | null; status: Material['status']}) {
  return statuses.find(([id])=>id===(row.issue ?? row.status))?.[1] ?? 'Review import details';
}

type Kind = string;
export function paperKind(m: Material): Kind {
  if (/\.(pptx|key)$/i.test(m.source || '')) {return 'slides';}
  if (/\.docx$/i.test(m.source || '')) {return 'docx';}
  if (/\.(png|jpe?g|heic|webp)$/i.test(m.source || '')) {return 'image';}
  if (m.kind === 'recording') {return 'audio';}
  if (m.kind === 'video_link') {return 'video';}
  if (m.kind === 'text') {return 'note';}
  return m.kind;
}
export function kindInfo(k: Kind): [string, string] {
  if (k === 'slides') {return ['file-text', 'Slides'];}
  if (k === 'docx') {return ['file-text', 'DOCX'];}
  const [icon, label] = MAT_KIND[k] ?? MAT_KIND.note ?? [];
  return [icon || 'file-text', label || 'Material'];
}

export type Model = {
  title: string; kind: Kind; status: Material['status']; wiki: number; dateLabel:string; issue?: Issue | null;
  by: string; year: number | null; venue: string; size: string; progress: number | null;
};
function statusHTML(m: Model) {
  if (m.status === 'processing' && m.progress === null) {
    return '<span class="mst" data-tone="accent"><i aria-hidden="true"></i>Reading</span>';
  }
  if (m.status==='failed' || m.status==='attention' || m.issue) {
    return '<span class="mst" data-tone="'+(m.status==='failed'?'danger':'warn')+'"><i aria-hidden="true"></i>'+esc(issueLabel(m))+'</span>';
  }
  return matStatus(m);
}

export function materialRow(m: Model) {
  const [icon, kind] = kindInfo(m.kind);
  const status = statusHTML(m);
  const year = `<button type="button" class="d" aria-haspopup="dialog" aria-label="${label('Edit publication date for','Изменить дату публикации')} ${esc(m.title)}">${esc(m.dateLabel)}</button>`;
  const by = m.by || kind;
  return `<td><div class="mt-material"><span class="mt-kind" title="${kind}">${ic(icon)}</span><div class="mt-copy">
      <div class="mt-titleline"><span class="mt-name">${esc(m.title)}</span>${status}</div>
      <div class="mt-sub">${[esc(by), esc(m.venue)].filter(Boolean).join(' · ')}</div>
    </div></div></td>
    <td class="mt-size">${esc(m.size)}</td>
    <td class="mt-date">${year}</td>
    <td class="num">${esc(m.wiki)}</td>`;
}

// src/js/mat50.js. Use the supplied cover with a shared final-frame halftone.
const kindOf = (m: {kind: string}) => (['audio', 'video', 'slides'].includes(m.kind) ? 'media' : ['image', 'note', 'docx'].includes(m.kind) ? 'note' : m.kind === 'link' ? 'web' : m.kind);
export const coverHTML = (m: Model, big = false) => {
  const words = m.title.split(':')[0] ?? m.title;
  const who = (m.by.split(',')[0] ?? '').trim().split(/\s+/).pop();
  return `<span class="m50c${big ? ' m50c--big' : ''}" data-tone="${tone(kindOf(m))}" aria-hidden="true">
    <span class="m50c__fx" data-fx="halftone"><svg class="fx-halftone" aria-hidden="true" width="100%" height="100%"><use href="#material-cover"/></svg></span>
    <span class="m50c__k">${esc(kindInfo(m.kind)[1] || '')}</span>
    <b class="m50c__t">${esc(words.length > 64 ? `${words.slice(0, 63)}…` : words)}</b>
    <span class="m50c__a">${[who, m.dateLabel].flatMap(part => part ? [esc(part)] : []).join(' · ')}</span></span>`;
}
export function tilt(e: PointerEvent) {
  if (!isElement(e.target)) {return;}
  const b = e.target.closest('.m50s__b');
  if (!b) {return;}
  const c = b.querySelector<HTMLElement>('.m50c'), r = b.getBoundingClientRect();
  if (!c) {return;}
  const x = (e.clientX - r.left) / r.width - 0.5, y = (e.clientY - r.top) / r.height - 0.5;
  c.style.transform = `perspective(700px) rotateY(${(x * 10).toFixed(2)}deg) rotateX(${(-y * 8).toFixed(2)}deg) translateY(-3px)`;
}

// src/js/core.js · SK.ui.seg (iconless options in intake)
function seg(items: Array<[string, string]>, cur: string | undefined, act: string, label: string) {
  return `<div class="seg" role="group"${label ? ` aria-label="${esc(label)}"` : ''}>${items.map(([v, l]) =>
    `<button type="button" data-act="${act}" data-v="${v}" aria-pressed="${v === cur}">${l}</button>`).join('')}</div>`;
}

// src/js/intake.js. The surrounding <li> owns action dispatch.
type Staged = {id: string; name: string; keep: string; kind?: keyof typeof TAG; size?: string;
  retry?:boolean; wiki?:boolean; busy?:boolean; dup?: string; bad?: string; take?: string; video?: boolean};
export function itemHTML(it: Staged) {
  let sub;
  if (it.dup) {sub = `<span class="ai-dup">Already in your library — <button class="ai-a" ${it.busy?'disabled':''} data-act="ai-open-dup" data-id="${esc(it.dup)}">open it</button>. It won’t be added twice.</span>`;}
  else if (it.bad) {sub = `<span class="ai-bad" role="alert">${esc(it.bad)}</span>${it.retry ? ` <button type="button" class="ai-a" data-act="ai-check" ${it.busy?'disabled':''}>Retry</button>`:''}`;}
  else {sub = `${it.size ? `${esc(it.size)} · ` : ''}keeps ${esc(it.keep)}`;}
  const wiki=it.wiki===undefined?'':`<button type="button" class="ai-a" role="checkbox" data-act="ai-wiki-row"
    aria-checked="${it.wiki}" aria-label="Add ${esc(it.name)} to Wiki" ${it.busy?'disabled':''}>Wiki ${it.wiki?'on':'off'}</button>`;
  const take = it.kind === 'link' && it.video ? `<div class="ai-take">${seg([['text', 'Page text'], ['video', 'Transcript'], ['both', 'Both']], it.take, 'ai-take', 'Take from the page').replaceAll('data-act="ai-take"', `data-act="ai-take" data-id="${esc(it.id)}"`)}</div>` : '';
  return `<span class="ai-tag">${it.kind ? TAG[it.kind] : 'File'}</span>
    <div class="ai-t"><b>${esc(it.name)}</b><small>${sub} ${wiki}</small>${take}</div>
    <button class="ib sm" data-act="ai-rm" data-id="${esc(it.id)}" aria-label="Remove ${esc(it.name)}">${ic('x')}</button>`;
}

// src/js/drop49.js
export const box = (k: 'chat' | 'lib', r: {l: number; t: number; w: number; h: number}, title: string, sub: string, on: boolean) => `<div class="d9-t" data-t="${k}" data-on="${on}" style="left:${r.l}px;top:${r.t}px;width:${r.w}px;height:${r.h}px">
    <svg class="d9-ants" aria-hidden="true"><rect x="1" y="1" rx="18" ry="18" width="${r.w - 2}" height="${r.h - 2}"/></svg>
    <span class="d9-t__l"><b>${esc(title)}</b><small>${esc(sub)}</small></span></div>`;

// src/js/fx50.js · SK.dd.btn and listHTML. The server filters folder pages.
export type Option = readonly [string, string, string?];
export function optionHTML([v, l, sub]: Option, selected: string | undefined) {
  return `<button type="button" class="dd50__o" role="option" data-act="dd50-pick" data-v="${esc(v)}" aria-selected="${v === selected}">
      <span class="dd50__ck" aria-hidden="true"><svg viewBox="0 0 16 16"><path d="M3.5 8.5 6.5 11.5 12.5 4.5"/></svg></span><span class="t"><b>${esc(l)}</b>${sub ? `<small>${esc(sub)}</small>` : ''}</span></button>`;
}
export function valueHTML(caption: string) {
  return `<span class="dd50__v">${esc(caption)}</span><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 6.5 8 10l3.5-3.5"/></svg>`;
}

// src/js/mat50.js · paneHTML and shelfHTML. The folder control, linked
// pages and decks are mounted separately so each can page independently.
export function paneHTML(m: Model & {id: string}) {
  const label = m.issue==='changed'?'Review source':m.issue==='ocr'?'Review text':m.status==='failed'?'Review import':'Open';
  return `${coverHTML(m, true)}
      <h2 class="m50p__t">${esc(m.title)}</h2>
      <p class="m50p__by">${esc(m.by)}</p>
      <div class="m50p__acts"><button class="btn fill sm" data-act="mt-open" data-id="${esc(m.id)}">${label}</button><button class="btn line sm" data-act="m50-ask" data-id="${esc(m.id)}">Ask</button><button class="btn line sm" data-act="m50-cards" data-id="${esc(m.id)}">Make cards</button></div>
      ${statusHTML(m) ? `<div class="m50p__st">${statusHTML(m)}</div>` : ''}`;
}
