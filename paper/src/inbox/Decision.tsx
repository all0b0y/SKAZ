import { useState } from 'react';
import { get, go, Icon, invalidate, report, send, toast, useData } from '../core';
import { plural } from '../reference/core';
import type { KbCorrection, KbNotification as Notice } from '../types';
import { field, hasTarget, keep, mark, material, open, originalPath, pageId, refresh } from './data';
import { TONE } from './reference';

function Compare({n}: {n:Notice}) {
  const sides = n.payload.sides;
  if (!Array.isArray(sides)) {return null;}
  return <div className="nb-cmp">
    {sides.slice(0, 2).map((s, i) => {
      if (!s || typeof s !== 'object' || Array.isArray(s)) {return null;}
      const c = s.citation;
      const location = c && typeof c === 'object' && !Array.isArray(c) &&
        (typeof c.page === 'number' ? ', p. ' + c.page : typeof c.seg === 'number' ? ' · §' + c.seg : '');
      return <figure key={i}>
        <figcaption>{typeof s.material_title === 'string' ? s.material_title : 'Source'}{location}</figcaption>
        <blockquote>{typeof s.text === 'string' ? s.text : ''}</blockquote>
      </figure>;
    })}
  </div>;
}

function Corrections({n, words, unchecked, toggle, busy}: {
  n:Notice; words:Array<KbCorrection>; unchecked:ReadonlySet<string>; toggle:(id:string)=>void; busy:boolean;
}) {
  const id = material(n);
  const times = n.payload.word_times;
  return <>
    <div className="nb-corr" role="group" aria-label="Corrections">
      {words.map((word, i) => {
        const value = times && typeof times === 'object' && !Array.isArray(times) ? times[word.id] : undefined;
        const ms = typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
        const t = ms === null ? '' : [Math.floor(ms / 60_000), Math.floor(ms / 1000) % 60].map(s => String(s).padStart(2, '0')).join(':');
        return <label className="nb-corr__r" key={word.id}>
          <input type="checkbox" data-act="nb-corr" data-i={i} checked={!unchecked.has(word.id)} disabled={busy}
            onChange={() => toggle(word.id)}/><span className="box" aria-hidden="true"><Icon name="check"/></span>
          <del>{word.before}</del><span className="nb-arw" aria-hidden="true">→</span><ins>{word.after}</ins>
          {/* A video starts playing here. A sound recording has no player and opens its text at this time. */}
          {ms !== null && <button type="button" className="nb-ts" data-act="nb-play" data-t={t} aria-label={'Open at ' + t}
            onClick={e => {
              e.preventDefault();
              void mark(n).catch(report);
              go('materials', {m:id, seg:word.seg, t:ms, autoplay:1});
            }}>
            <Icon name="clock"/>{t}
          </button>}
        </label>;
      })}
    </div>
    <p className="nb-why">{words.length ? 'Unticked words stay as heard.' : 'No doubtful words remain.'}</p>
  </>;
}

// src/js/inbox.js decisionCard, decisionActs and detail. Never use payload text as HTML.
export function Decision({n, expanded, toggle, when, highlighted}: {
  n:Notice; expanded:boolean; toggle:()=>void; when:string; highlighted:boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [unchecked, setUnchecked] = useState(new Set<string>());
  const [address, edit] = useState('');
  const link = n.kind === 'link_failed';
  const compare = n.kind === 'discrepancy';
  const corr = n.kind === 'doubtful_corrections';
  const id = material(n);
  const ids = Array.isArray(n.payload.correction_ids) ? new Set(n.payload.correction_ids.filter((a):a is string => typeof a === 'string')) : new Set<string>();
  const loadWords = () => get<Array<KbCorrection>>('/kb/materials/' + encodeURIComponent(id) + '/corrections');
  const words = useData(corr && expanded && id ? 'materials:corrections:' + id : null, loadWords);
  const pending = (entries:Array<KbCorrection>) => entries.filter(item => ids.has(item.id) && item.state === 'doubtful');
  const rows = words.data && pending(words.data);
  const count = rows ? rows.filter(item => !unchecked.has(item.id)).length : ids.size - unchecked.size;
  const supports = (action:string) => n.actions.some(a => a.id === action);
  function toggleWord(key:string) {
    const next = new Set(unchecked);
    if (!next.delete(key)) {next.add(key);}
    setUnchecked(next);
  }
  async function resolve() {
    if (busy) {return;}
    if (link && !expanded) { toggle(); return; }
    setBusy(true);
    try {
      let label = 'Link updated';
      if (corr) {
        const remaining = pending(await loadWords());
        const accepted = remaining.filter(word => !unchecked.has(word.id));
        if (!accepted.length && remaining.length) { words.reload(); return; }
        // The resolver only accepts still-doubtful entries from this exact notification.
        // Keep unticked words first so the subsequent wiki re-check is a single batch.
        for (const word of remaining) {
          if (unchecked.has(word.id)) {await send('POST', '/kb/corrections/' + encodeURIComponent(word.id) + '/keep');}
        }
        label = plural(accepted.length, 'correction', 'corrections') + ' accepted';
      }
      await send('POST', originalPath(n) + '/resolve', corr ? {action:'accept_all'} : {action:'fix_url', text:address.trim()});
      await send('POST', originalPath(n) + '/read').catch(report);
      invalidate('materials');
      invalidate('wiki');
      refresh();
      toast(label,'ok');
    } catch (error) { words.reload(); refresh(); report(error); }
    finally { setBusy(false); }
  }
  async function preserve() {
    if (busy) {return;}
    setBusy(true);
    try { await keep(n); }
    catch (error) { report(error); }
    finally { setBusy(false); }
  }
  return <li className="nb-q" data-id={n.id} data-tone={TONE[n.kind]} data-open={expanded} data-hl={highlighted || undefined}>
    <i className="nb-q__dot" aria-hidden="true"/>
    <button type="button" className="nb-q__t" data-act="nb-expand" data-id={n.id} aria-expanded={expanded} onClick={toggle}>
      <b>{n.title}</b><span>{link && field(n,'url') && <><span className="nb-mono"><s>{field(n,'url')}</s></span> · </>}{n.body}</span>
    </button>
    <span className="nb-when">{when}</span>
    <div className="nb-q__acts">
      {(link || (compare && supports('keep_both'))) && <button type="button" className="btn ghost sm" data-act="nb-resolve"
        data-id={n.id} data-how="dismiss" disabled={busy} onClick={() => void preserve()}>{link ? 'Keep old' : 'Keep'}</button>}
      {compare && pageId(n) && <button type="button" className="btn fill sm" data-act="nb-fix" data-id={n.id}
        onClick={() => void open(n).catch(report)}>See the fix</button>}
      {link && supports('fix_url') && <button type="button" className="btn fill sm" data-act="nb-resolve" data-how="link" data-id={n.id}
        disabled={busy || (expanded && !address.trim())} onClick={() => void resolve()}>Update</button>}
      {corr && id && <button type="button" className="btn ghost sm" data-act="nb-open-mat" data-id={n.id}
        onClick={() => void open(n).catch(report)}>Read in context</button>}
      {corr && id && supports('accept_all') && <button type="button" className="btn fill sm" data-act="nb-resolve" data-how="corr" data-id={n.id}
        disabled={busy || !count} onClick={() => void resolve()}>
        Accept <span className="nb-cn tnum">{count}</span></button>}
      {!link && !compare && !corr && hasTarget(n) && <button type="button" className="btn fill sm" onClick={() => void open(n).catch(report)}>Open</button>}
    </div>
    <div className="nb-q__fold"><div><div className="nb-q__more">{expanded && <>
      {compare && <Compare n={n}/>}
      {link && <><label className="field"><input type="url" aria-label="New address" autoFocus maxLength={2000}
        placeholder="New address" disabled={busy} value={address} onChange={e => edit(e.target.value)}
        onKeyDown={e => { if (e.key === 'Enter' && address.trim()) {void resolve();} }}/></label>
        <p className="nb-why">Updating re-reads the page at the new address.</p></>}
      {corr && rows && <Corrections n={n} words={rows} unchecked={unchecked} toggle={toggleWord} busy={busy}/>}
      {words.error && <p role="alert">{words.error.message}<button type="button" className="btn ghost sm" onClick={words.reload}>Retry</button></p>}
    </>}</div></div></div>
  </li>;
}
