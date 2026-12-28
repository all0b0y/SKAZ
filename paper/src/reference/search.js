// R053 src/js/search.js and core.js. Reuse the two-pane palette, commands,
// highlighting and previews with a bounded data projection per search.
import { $, $$, ic, esc, plural, MAT_KIND, WIKI_KIND, STUDY_KIND, matStatus } from './core';
import { modes } from '../composer/paper';
import { chatTitle } from '../chats/model';
import { rows as settings, sections } from '../settings/catalog';
const recent = [];
export const template = `<div class="ps" role="dialog" aria-label="Search">
      <div class="ps-top">${ic('search')}<input type="text" placeholder="Search the library — or ask it" aria-label="Search" autocomplete="off" spellcheck="false"><kbd>esc</kbd></div>
      <div class="ps-scopes" role="tablist" aria-label="Where to search"></div>
      <div class="ps-body">
        <div class="ps-list" role="listbox" aria-label="Results"></div>
        <div class="ps-pv" aria-live="polite"></div>
      </div>
      <div class="ps-foot">
        <span><kbd role="img" aria-label="Arrow up">${ic('arrow-up')}</kbd><kbd role="img" aria-label="Arrow down">${ic('arrow-down')}</kbd> choose</span>
        <span><kbd role="img" aria-label="Enter">${ic('corner-down-left')}</kbd> open</span>
        <span><kbd>Tab</kbd> next scope</span><span class="sp"></span><span>${ic('sparkles')}First row asks your library</span>
      </div>
    </div>`;
const fold = (t) => String(t || '').normalize('NFKD').replaceAll(/\p{M}/gu, '').toLowerCase();
const mark = (text, q) => {
  const t = esc(text);
  if (!q) {return t;}
  const words = q.slice(0,500).split(/\s+/).filter((w) => w.length > 1).map((w) => w.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`));
  return words.length ? t.replaceAll(new RegExp(`(${words.join('|')})`, 'gi'), '<mark>$1</mark>') : t;
};
const formatter = new Intl.DateTimeFormat('en-US',{day:'numeric', month:'short',year:'numeric'});
const date = value => value && !Number.isNaN(Date.parse(value)) ? formatter.format(Date.parse(value)) : '—';
const settingsRows = settings.map(r=>({...r,sectionLabel:sections.find(s=>s[0]===r.section)?.[1]}));
export function open(box,controls) {
  const D = { recent, modes, materials:[], wiki:[], study:[], chats:Object.create(null), studyStats:{} };
  const SK = {MAT_KIND,WIKI_KIND,STUDY_KIND,matStatus,settingsRows,
    dialog:{close:controls.close}, go:controls.go, newChat:q=>controls.go('chats',{prompt:q,ask:1}), rec:{start:controls.record}};
  const MAT = new Map(), WIKI = new Map(), STUDY = new Map(), FOLDER = new Map();
Object.assign(SK, {
  MAT, WIKI, STUDY, FOLDER, MAT_KIND, WIKI_KIND, STUDY_KIND,
  mat: (id) => MAT.get(id), page: (id) => WIKI.get(id), deck: (id) => STUDY.get(id), folder: (id) => FOLDER.get(id),
});
/** Any library object as one shape: what it is, how it looks and where it opens. */
SK.item = (id) => {
  if (MAT.has(id)) {
    const m = MAT.get(id);
    return { id, type: 'material', title: m.title, icon: MAT_KIND[m.kind][0], kind: MAT_KIND[m.kind][1], meta: `${m.by.split(',')[0]} · ${m.year}`, go: ['materials', { m: id }], obj: m };
  }
  if (WIKI.has(id)) {
    const p = WIKI.get(id);
    return { id, type: 'wiki', title: p.title, icon: WIKI_KIND[p.kind][0], kind: `Wiki · ${WIKI_KIND[p.kind][1]}`, meta: `${plural(p.sources.length, 'source', 'sources')}`, go: ['wiki', { p: id }], obj: p };
  }
  if (STUDY.has(id)) {
    const s = STUDY.get(id);
    return { id, type: 'study', title: s.title, icon: STUDY_KIND[s.kind][0], kind: STUDY_KIND[s.kind][1], meta: s.kind === 'deck' ? `${s.cards} cards${s.due ? ` · ${s.due} due` : ''}` : `${s.cards} questions`, go: ['study', s.kind === 'test' ? {test:id} : {d:id}], obj: s };
  }
  if (D.chats[id]) { const c = D.chats[id]; return { id, type: 'chat', title: c.title, icon: c.place ? 'compass' : 'message-circle', kind: c.place ? 'Explore' : 'Chat', meta: '',
    go: c.place ? ['explore', c.topic_id ? { t: c.topic_id } : { c: id }] : ['chats', { c: id }], obj: c }; }
  return null;
};
  const SCOPES = [['all', 'All'], ['materials', 'Materials'], ['wiki', 'Wiki'], ['study', 'Study'], ['chats', 'Chats'], ['settings', 'Settings']];
  let scope = 'all', hl = 0, rows = [];

  function index() {
    const ix = [];
    for (const m of D.materials) {ix.push({ g: 'materials', id: m.id, t: m.title, s: [m.by.split(',')[0], m.year].filter(Boolean).join(" · ") || SK.MAT_KIND[m.kind][1], icon: SK.MAT_KIND[m.kind][0], hay: `${m.title} ${m.by} ${m.venue} ${esc(m.year)}` });}
    for (const p of D.wiki) {ix.push({ g: 'wiki', id: p.id, t: p.title, s: SK.WIKI_KIND[p.kind][1], icon: SK.WIKI_KIND[p.kind][0], hay: `${p.title} ${p.summary}` });}
    for (const s of D.study) {ix.push({ g: 'study', id: s.id, t: s.title, s: SK.STUDY_KIND[s.kind][1], icon: SK.STUDY_KIND[s.kind][0], hay: s.title });}
    for (const [id, c] of Object.entries(D.chats)) {ix.push({ g: 'chats', id, t: c.title, s: `${c.place ? 'Explore · ' : ''}${c.answers ? plural(c.answers, 'answer', 'answers') : 'Empty'}`, icon: c.place ? 'compass' : 'message-circle', hay: `${c.title} ${c.last || ''}` });}
    for (const r of SK.settingsRows || []) {ix.push({ g: 'settings', id: r.id, t: r.label, s: r.sectionLabel, icon: 'settings', hay: `${r.label} ${r.hint || ''} ${r.group} ${r.sectionLabel} ${r.keywords || ''}`, row: r });}
    return ix;
  }
  function results(q) {
    const words = fold(q).split(/\s+/).filter(Boolean);
    const IX = index();
    const hit = IX.filter((x) => (scope === 'all' || x.g === scope) && (x.g!=='settings' || words.every((w) => fold(x.hay).includes(w))));
    const counts = Object.fromEntries(SCOPES.map(([s]) => [s, 0]));
    for (const x of IX) {if ((x.g!=='settings' || words.every((w) => fold(x.hay).includes(w)))) { counts[x.g] += 1; counts.all += 1; }}
    for (const key of ['materials','wiki','chats','study']) {
      if (counts[key] === D.limit) {
        counts[key] += '+';
        if (typeof counts.all === 'number') {counts.all += '+';}
      }
    }
    return { hit, counts };
  }

  function preview(x, q) {
    if (!x) {return '<div class="ps-pv__empty">Nothing to preview</div>';}
    if (x.ask) {
      const m = D.modes[SK.focus?.homeMode?.() || 'library'];
      return `<div class="ps-pv__k">New chat</div><h3>${esc(x.q)}</h3>
        <p>Asks ${esc(m.short.toLowerCase())} and opens a new chat. The answer cites its sources.</p>
        <div class="ps-dots" aria-hidden="true">${'<i></i>'.repeat(24)}</div>`;
    }
    if (x.jump) {return `<div class="ps-pv__k">Go to</div><h3>${esc(x.t)}</h3><p>${esc(x.s || '')}</p>`;}
    if (x.recent) {return `<div class="ps-pv__k">Recent search</div><h3>${esc(x.t)}</h3><p>Runs the search again.</p>`;}
    if (x.g === 'settings') {
      const r = x.row;
      return `<div class="ps-pv__k">Settings · ${esc(r.sectionLabel)}${r.group ? ` · ${esc(r.group)}` : ''}</div><h3>${mark(r.label, q)}</h3>
        ${r.hint ? `<p>${mark(r.hint, q)}</p>` : ''}<div class="ps-pv__go">${ic('corner-down-left')}Opens Settings at this row</div>`;
    }
    const it = SK.item(x.id);
    if (!it) {return '';}
    if (it.type === 'material') {
      const m = it.obj, cited = m.refs.map(title=>({title}));
      return `<div class="ps-pv__k">${esc(it.kind)} · ${esc(SK.folder(m.folder)?.name || '')}</div>
        <h3>${mark(m.title, q)}</h3><p class="ps-pv__by">${esc([m.by,m.year,m.venue].filter(Boolean).join(' · '))}</p>
        <dl class="ps-kv"><dt>Size</dt><dd>${esc(m.size || '—')}</dd>
        <dt>Cited in</dt><dd>${m.cited ? plural(m.cited, 'wiki page', 'wiki pages') : '—'}</dd></dl>
        ${SK.matStatus(m) ? `<div class="ps-pv__st">${SK.matStatus(m)}</div>` : ''}
        ${cited.length ? `<div class="ps-refs">${cited.slice(0, 3).map((p) => `<span class="ps-ref">${ic('lightbulb')}${esc(p.title)}</span>`).join('')}</div>` : ''}`;
    }
    if (it.type === 'wiki') {
      const p = it.obj;
      return `<div class="ps-pv__k">${esc(it.kind)} · updated ${esc(p.updated)}</div>
        <h3>${mark(p.title, q)}</h3><p>${mark(p.summary, q)}</p>
        <div class="ps-src"><span>${plural(p.sourceCount, 'source', 'sources')}</span><span class="ps-dotn" aria-hidden="true">${'<i></i>'.repeat(Math.min(p.sourceCount,48))}</span></div>
        <div class="ps-refs">${p.links.slice(0, 4).map((l) => `<span class="ps-ref">${ic('route')}${esc(l)}</span>`).join('')}</div>`;
    }
    if (it.type === 'study') {
      const s = it.obj;
      return `<div class="ps-pv__k">${esc(it.kind)}</div><h3>${mark(s.title, q)}</h3>
        <dl class="ps-kv"><dt>${s.kind === 'test' ? 'Questions' : 'Cards'}</dt><dd>${esc(s.cards)}</dd>${s.kind === 'deck' ? `<dt>Due</dt><dd>${esc(s.due || 'Nothing today')}</dd>` : ''}
        ${s.retention ? `<dt>Recall</dt><dd>${Math.round(s.retention * 100)}%</dd>` : ''}<dt>Next</dt><dd>${esc(s.next || '—')}</dd></dl>`;
    }
    const c = it.obj;
    const last = c.last ? {q:c.last} : null;
    return `<div class="ps-pv__k">Chat</div><h3>${mark(c.title, q)}</h3>
      ${last ? `<p class="ps-pv__q">«${esc(last.q)}»</p>` : '<p>No messages yet.</p>'}
      ${c.answers ? `<p class="t-meta">${plural(c.answers, 'answer', 'answers')} · ${esc(c.when || 'Today')}</p>` : ''}`;
  }

    let timer, generation=0, loading=false;
    const update = data => {
      D.limit=data.limit;
      for (const map of [MAT,WIKI,STUDY,FOLDER]) {map.clear();}
      D.materials = data.materials.map(m => {
        const kind=({recording:'audio',video_link:'video',text:'note',docx:'note'})[m.kind] || m.kind;
        FOLDER.set(m.folder,{name:m.folder});
        const item={ ...m, kind:Object.hasOwn(MAT_KIND,kind)?kind:'note',by:String(m.author||''),
          refs:m.refs||[],
          size:m.pages?plural(m.pages,'page','pages'):m.bytes?Math.ceil(m.bytes/1024)+' KB':'' };
        MAT.set(m.id,item);
        return item;
      });
      D.wiki=data.wiki.filter(p=>Object.hasOwn(WIKI_KIND,p.kind)).map(p=>{
        const summary=(p.summary||'').replaceAll(/\[\[Materials\/[^\]]*(?:\]\]|$)/g,'')
          .replaceAll(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g,(_,name,alias)=>alias||name)
          .replaceAll(/\[\[[^\]]*$|\*\*|^#+\s+/gm,'').trim();
        const item={...p,summary,sourceCount:p.sources,sources:[],links:p.links||[],updated:date(p.updated)};
        WIKI.set(p.id,item);
        return item;
      });
      D.study=data.study.filter(d=>Object.hasOwn(STUDY_KIND,d.kind));
      for(const d of D.study) {STUDY.set(d.id,d);}
      D.chats=Object.create(null);
      for(const c of data.chats) {D.chats[c.id]={...c,title:chatTitle(c.title),when:date(c.updated_at)};}
    };
    const input = $('input', box), list = $('.ps-list', box), pv = $('.ps-pv', box), tabs = $('.ps-scopes', box);
    const draw = () => {
      const q = input.value.trim();
      const { hit, counts } = q ? results(q) : { hit: [], counts: null };
      tabs.innerHTML = SCOPES.map(([s, l]) => `<button role="tab" data-s="${s}" aria-selected="${s === scope}">${l}${counts ? `<span class="n">${counts[s]}</span>` : ''}</button>`).join('');
      let out;
      if (!q) {
        out = [...D.recent.map((r) => ({ recent: true, t: r, icon: 'history', g: 'Recent' })),
          { jump: true, t: 'New chat', s: 'Starts from the splash with your focus', icon: 'square-pen', g: 'Jump to', go: ['chats', {}] },
          { jump: true, t: 'Due cards', s: `${D.studyStats.due === null || D.studyStats.due === undefined ? 'Study' : D.studyStats.due+' cards · about '+D.studyStats.minutes+' min'}`, icon: 'layers', g: 'Jump to', go: ['study', {}] },
          { jump: true, t: 'Decisions waiting', s: 'Inbox', icon: 'inbox', g: 'Jump to', go: ['notifications', {}] },
          { jump: true, t: 'Record a lecture', s: 'Titlebar · into Materials', icon: 'mic', g: 'Jump to', act: () => SK.rec?.start() }];
      } else {
        out = [{ ask: true, q, icon: 'sparkles', t: `Ask: ${q}`, g: 'Ask' }, ...hit.slice(0, 12).map((x) => ({ ...x, gl: { materials: 'Materials', wiki: 'Wiki', study: 'Study', chats: 'Chats', settings: 'Settings' }[x.g] }))];
      }
      // Coming from a catalog query, Enter must open the first matching document.
      // The normal command palette still offers its usual Ask shortcut.
      if (controls.initialQuery) {out=out.filter(x=>!x.ask);}
      rows = out;
      hl = Math.min(hl, Math.max(0, rows.length - 1));
      let g = '';
      list.innerHTML = rows.map((x, i) => {
        const grp = x.gl || x.g;
        const head = grp !== g ? `<div class="ps-sec">${esc(grp)}</div>` : '';
        g = grp;
        return `${head}<button class="ps-row${x.ask ? ' ps-row--ask' : ''}${i === hl ? ' is-hl' : ''}" role="option" aria-selected="${i === hl}" data-i="${i}" data-group="${esc(x.g)}">
          <span class="ps-row__ic">${ic(x.icon)}</span><span class="t">${x.ask ? `Ask <b>«${esc(q)}»</b>` : mark(x.t, q)}${x.s ? `<small>${esc(x.s)}</small>` : ''}</span>
          <kbd aria-hidden="true">${ic('corner-down-left')}</kbd></button>`;
      }).join('') + (q && !loading && !hit.length ? `<div class="ps-none">Nothing in ${scope === 'all' ? 'the library' : SCOPES.find(([s]) => s === scope)[1].toLowerCase()} matches${controls.initialQuery?'':' — the first row can still ask'}.</div>` : '');
      pv.innerHTML = preview(rows[hl], q);
      list.querySelector('.is-hl')?.scrollIntoView({ block: 'nearest' });
    };
    const go = (x) => {
      if (!x) {return;}
      if (x.recent) { input.value = x.t; search(); return; }
      const q = input.value.trim();
      if (q) { const i=recent.indexOf(q); if(i>=0){recent.splice(i,1);}recent.unshift(q);recent.length=Math.min(5,recent.length); }
      SK.dialog.close();
      if (x.ask) { SK.newChat?.(x.q); return; }
      if (x.act) { x.act(); return; }
      if (x.go) { SK.go(...x.go); return; }
      if (x.g === 'settings') { SK.go('settings', { tab:x.row.section, row:x.row.id, tt:['installed','humanizer'].includes(x.row.id)?'skills':undefined }); return; }
      const it = SK.item(x.id);
      if (it) {SK.go(...it.go);}
    };
    list.addEventListener('click', (e) => { const b = e.target.closest('[data-i]'); if (b) {go(rows[Number(b.dataset.i)]);} });
    list.addEventListener('pointermove', (e) => {
      const b = e.target.closest('[data-i]');
      if (!b || Number(b.dataset.i) === hl) {return;}
      hl = Number(b.dataset.i);
      $$('.ps-row', list).forEach((r) => { const on = Number(r.dataset.i) === hl; r.classList.toggle('is-hl', on); r.setAttribute('aria-selected', String(on)); });
      pv.innerHTML = preview(rows[hl], input.value.trim());
    });
    tabs.addEventListener('click', (e) => { const b = e.target.closest('[data-s]'); if (!b) {return;} scope = b.dataset.s; hl = 0; draw(); input.focus(); });
    input.maxLength=500;
    const search=()=>{
      clearTimeout(timer);
      const n=++generation, q=input.value.trim(), at=performance.now();
      hl=0;
      loading=!!q;
      update({materials:[],wiki:[],study:[],chats:[]});
      draw();
      if(!q) {controls.pending(false);return;}
      const request = async()=>{
        controls.pending(true);
        try {
          const result=await controls.load(q);
          if(n!==generation) {return;}
          loading=false;
          update(result);
          draw();
          requestAnimationFrame(()=>{if(n===generation) {controls.measure(performance.now()-at);}});
        } catch(error) {
          if(n===generation){ loading=false;controls.error(error);draw(); }
        } finally {
          if(n===generation) {controls.pending(false);}
        }
      };
      timer=setTimeout(()=>{ void request(); },100);
    };
    input.addEventListener('input',search);
    input.addEventListener('keydown', (e) => {
      if(e.isComposing){return;}
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); if (rows.length) {hl = (hl + (e.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length;} draw(); }
      else if (e.key === 'Enter') { e.preventDefault(); go(rows[hl]); }
      else if (e.key === 'Tab') { e.preventDefault(); const i = SCOPES.findIndex(([s]) => s === scope); scope = SCOPES[(i + (e.shiftKey ? -1 : 1) + SCOPES.length) % SCOPES.length][0]; hl = 0; draw(); }
    });
    if (controls.initialQuery) {
      scope='materials';
      $('.ps-foot > span:last-child',box)?.remove();
      input.placeholder='Search the library';
      input.value=controls.initialQuery;
      search();
    }
    else {draw();}
    input.focus();
    controls.overview().then(stats=>{
      D.studyStats={due:stats.due,minutes:stats.estimated_minutes};
      if(box.isConnected && !input.value){draw();}
    },()=>{});
    return ()=>{clearTimeout(timer);generation++;};
}
