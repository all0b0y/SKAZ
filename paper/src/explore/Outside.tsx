import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { go, invalidate, report, SelectionBar, send, toast, useFinder, useLook } from '../core';
import { AnimalLoader } from '../shared/AnimalLoader';
import type { KbFinding, KbFindingImported, KbPublicationDate } from '../types';
import { YearFilter, labelYears } from '../shared/YearFilter';
import type { Years } from '../shared/YearFilter';
import type { Allow } from './consent';
import { findingPath } from './decide';
import { Paper } from './Paper';
import { reason, recountWaiting, running, useFindings, useSearch } from './data';
import { PaperCheck, usePaperChecks } from './ChatPapers';
import type { DecisionChoice, Recent } from './data';

import { clamp } from '../reference/core';
function distinctWorks(items:Array<KbFinding>) {
  const works = new Map<string,KbFinding>();
  for (const item of items) {
    if (!works.has(item.work.id)) {works.set(item.work.id,item);}
  }
  return works;
}
/** Papers without a topic: those a chat found, and those that continue the library. */
const KINDS = ['chat','library'] as const;
function groupFindings(items:Array<KbFinding>, hidden:ReadonlySet<string>, years:Years|undefined,
    revisions: ReadonlyMap<string,KbPublicationDate>) {
  const groups = new Map<string, { kind:(typeof KINDS)[number]; items:Array<KbFinding> }>();
  const undated = new Map<string, { kind:(typeof KINDS)[number]; items:Array<KbFinding> }>();
  for (const kind of KINDS) {
    for (const item of items) {
      if (hidden.has(item.work.id) || reason(item) !== kind) {continue;}
      const key = kind + ':' + (kind === 'chat' ? item.origin.chat_id || item.run_id : '');
      const saved = revisions.get(item.work.id);
      const publication = saved ?? item.work.publication;
      const year = publication.year;
      if (years && year && (year > years.to || (publication.year_end ?? year) < years.from)) {continue;}
      const bucket = years && !year ? undated : groups;
      if (!bucket.has(key)) {bucket.set(key, {kind, items:[]});}
      bucket.get(key)?.items.push(saved ? {...item,work:{...item.work,publication}} : item);
    }
  }
  const last = [...groups.keys()].at(-1);
  undated.forEach((group,key) => {
    if (key === last && key === undated.keys().next().value) {groups.get(key)?.items.push(...group.items);}
    else {groups.set('undated:' + key,group);}
  });
  return groups;
}

// Dismiss and restore affect the work across all searches. Each batch finishes
// before the next starts so a failed request stops any further submissions.
async function changeWorks(items:Array<KbFinding>, operation:'dismiss'|'restore') {
  const done:Array<KbFinding> = [];
  for (let i=0; i<items.length; i+=3) {
    const batch = items.slice(i,i+3);
    const replies = await Promise.allSettled(batch.map(item => send('POST', findingPath(item) + '/' + operation)));
    const failed = replies.find(reply => reply.status === 'rejected');
    done.push(...batch.filter((_,index) => replies[index]?.status === 'fulfilled'));
    if (failed?.status === 'rejected') {
      const message = failed.reason instanceof Error ? failed.reason.message : 'Request failed.';
      return {done, error:(operation === 'dismiss' ? 'Hidden ' : 'Restored ') + done.length + ' of ' + items.length + '. ' + message};
    }
  }
  return {done, error:undefined};
}

function useCurrent<T>(value:T) {
  const latest = useRef(value);
  useLayoutEffect(() => { latest.current = value; }, [value]);
  return latest;
}


/** The papers chats found stay beside the topics until the user decides about them. */
export function Outside({run, allow}: {run?:string; allow:Allow}) {
  const calm = useLook().motion === 'calm';
  const results = useFindings();
  const checks = usePaperChecks(run);
  const search = useSearch(checks.data?.find(running));
  const [years, setYears] = useState<Years>();
  const [revisions, revise] = useState(new Map<string,KbPublicationDate>());
  const [sel, select] = useState<string>();
  const [imports, setImports] = useState(new Map<string,string>());
  const added = new Set(results.items.filter(f => imports.has(f.work.id)).map(f => f.id));
  const [hidden, setHidden] = useState(new Set<string>());
  const [busy, setBusy] = useState(new Set<string>());
  const [asking, wait] = useState(false);
  const pending = useRef(new Set<string>());
  useEffect(() => () => invalidate('explore:results'), []);
  useEffect(() => {
    function update(event:WindowEventMap['paper:publication']) {
      const {findingId,publication} = event.detail;
      const match = results.items.find(item => item.id === findingId);
      if (match) {revise(before => new Map(before).set(match.work.id,publication));}
    }
    window.addEventListener('paper:publication',update);
    return () => window.removeEventListener('paper:publication',update);
  },[results.items]);
  const groups = groupFindings(results.items,hidden,years,revisions);
  const visible = [...groups.values()].flatMap(g => g.items);
  const undated = visible.filter(item => !item.work.publication.year).length;
  const byId = new Map(visible.map(item => [item.id,item]));
  const ids = visible.map(x => x.id);
  const scope = useMemo(() => ({first:results.data,hidden,imports,years,revisions,loading:results.loading,error:results.error}),
    [results.data,hidden,imports,years,revisions,results.loading,results.error]);
  const latest = useCurrent(scope);
  function resolve(keys:Iterable<string>):Array<KbFinding> {
    const items:Array<KbFinding> = [];
    for (const id of keys) {
      const item = rows.records?.get(id) ?? byId.get(id);
      if (!item) {return [];}
      items.push(item);
    }
    return items;
  }
  const rows = useFinder<KbFinding>({
    ids,
    all:{scope, load:results.cursor || results.loading || results.error ? async signal => {
      const all = groupFindings(await results.all(signal),hidden,years,revisions);
      return new Map([...all.values()].flatMap(group => group.items.map(item => [item.id,item] as const)));
    } : undefined},
    onOpen:id => choose(id, false),
    onCopy:keys => {
      const items = resolve(keys);
      if (items.length) {void window.skazPaper.copyText(items.map(item => item.work.title).join('\n')).catch(report);}
    },
    onDelete:keys => {void skip(resolve(keys));},
  });
  const selected = resolve(rows.selected);
  const available = (item:KbFinding) => !imports.has(item.work.id) && !item.importing && !busy.has(item.work.id);
  const canChange = !!selected.length && selected.every(available) && !results.loading;
  const canSubmit = (items:Array<KbFinding>) => !!items.length && items.every(item => available(item) && !pending.current.has(item.work.id));
  function choose(id: string, scroll: boolean, force = false) {
    const next = !force && sel === id ? undefined : id;
    select(next);
    if (!next) {return;}
    const item = visible.find(f => f.id === next);
    if (item?.state === 'new') {void send('POST', findingPath(item) + '/seen').catch(report);}
    if (scroll) {requestAnimationFrame(() => document.querySelector('.x-row[data-id="' + CSS.escape(next) + '"]')?.scrollIntoView({
      block:'center', behavior:calm ? 'auto' : 'smooth',
    }));}
  }
  const loaded = useCurrent(results.cursor);
  function recount() {
    results.recount();
    recountWaiting();
  }
  async function undo(items:Array<KbFinding>, cursors:typeof results.cursor) {
    const {done,error} = await changeWorks(items,'restore');
    setHidden(before => {
      const next = new Set(before);
      done.forEach(f => next.delete(f.work.id));
      return next;
    });
    // Pages read while these papers were hidden came without them.
    if (done.length && loaded.current !== cursors) {invalidate('explore:results');}
    else if (done.length) {recount();}
    if (error) {report(error);}
  }
  async function skip(items:Array<KbFinding>) {
    if (rows.isPending()) {report('Wait for the selection to finish.'); return;}
    if (!canSubmit(items)) {
      report('Remove unavailable papers from the selection first.');
      return;
    }
    const targets = [...distinctWorks(items).values()];
    const cursors = loaded.current;
    targets.forEach(item => pending.current.add(item.work.id));
    rows.clear();
    try {
      const {done,error} = await changeWorks(targets,'dismiss');
      if (done.length) {
        const works = new Set(done.map(f => f.work.id));
        setHidden(before => new Set([...before, ...works]));
        recount();
        select(id => id && works.has(byId.get(id)?.work.id ?? '') ? undefined : id);
        toast(error ?? 'Hidden across Explore', error ? 'error' : 'info', {label:'Undo',onClick:() => undo(done, cursors)});
      } else if (error) {report(error);}
    } finally {
      targets.forEach(item => pending.current.delete(item.work.id));
    }
  }
  async function add(items: Array<KbFinding>) {
    rows.clear();
    const targets = distinctWorks(items);
    targets.forEach(item => pending.current.add(item.work.id));
    setBusy(before => new Set([...before,...targets.keys()]));
    let completed = 0;
    try {
      for (const item of targets.values()) {
        const saved = await send<KbFindingImported>('POST', findingPath(item) + '/materials');
        completed++;
        const label = saved.importing ? 'Adding…' : saved.content === 'link_only' ? 'Added · link only'
          : saved.content === 'abstract_only' ? 'Added · abstract only' : 'Added';
        setImports(before => new Map(before).set(item.work.id, label));
        if (targets.size === 1) {
          toast('«' + item.work.title + (saved.importing ? '» is being added to Materials' : '» is in Materials'), 'ok', saved.material_id ?
            {label:'Open', onClick:() => go('materials', {m:saved.material_id ?? undefined})} : undefined);
        }
      }
      if (completed > 1) {toast('Sent ' + completed + ' papers to Materials', 'ok');}
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Request failed.';
      report('Sent ' + completed + ' of ' + targets.size + ' papers to Materials. ' + message);
    } finally {
      targets.forEach(item => pending.current.delete(item.work.id));
      setBusy(before => new Set([...before].filter(id => !targets.has(id))));
      if (completed) {invalidate('materials');}
      if (completed) {recount();}
    }
  }
  async function request(items:Array<KbFinding>) {
    if (asking) {return;}
    if (rows.isPending()) {report('Wait for the selection to finish.'); return;}
    const stale = () => scope !== latest.current || !canSubmit(items);
    if (stale()) {report('Explore results changed. Select the papers again.'); return;}
    wait(true);
    try {
      if (!await allow('Add ' + items.map(f => f.work.title).join(', '))) {return;}
      if (stale()) {report('Explore results changed. Select the papers again.'); return;}
      void add(items);
    } finally { wait(false); }
  }
  async function check(row:Recent, choice?:DecisionChoice) {
    if (await allow('Search for «' + row.query + '»')) {void search.run(row.query, undefined, row, choice);}
  }
  const shortcuts = useCurrent({ids, sel, visible, added, choose, request, skip, rows, selected});
  useEffect(() => {
    function key(e: KeyboardEvent) {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || e.isComposing ||
          document.activeElement?.closest('input,textarea,[contenteditable=true]') || document.querySelector('.scrim,.pop')) {return;}
      const {ids, sel, visible, added, choose, request, skip, rows, selected} = shortcuts.current;
      const k = e.key.toLowerCase(), i = ids.indexOf(sel ?? '');
      if (k === 'j' || k === 'k') {
        const id = ids[clamp(i < 0 ? 0 : i + (k === 'j' ? 1 : -1), 0, ids.length - 1)];
        if (id) { e.preventDefault(); rows.clear(); choose(id, true, true); }
      } else if ((k === 'a' || k === 'x') && !e.repeat) {
        if (rows.isPending()) {e.preventDefault(); report('Wait for the selection to finish.'); return;}
        if (rows.selected.size) {
          e.preventDefault();
          if (k === 'a') {void request(selected);} else {void skip(selected);}
          return;
        }
        const item = visible[i];
        if (!item || added.has(item.id)) {return;}
        if (k === 'a') { e.preventDefault(); void request([item]); }
        if (k === 'x') {
          e.preventDefault();
          const next = visible[i + 1] || visible[i - 1];
          void skip([item]).then(() => { if (next) {choose(next.id, true, true);} });
        }
      }
    }
    document.addEventListener('keydown', key);
    return () => document.removeEventListener('keydown', key);
  }, [shortcuts]);
  return <div className="pg"><div className="pg-in x-pg">
    {checks.error && <button type="button" className="btn ghost sm" onClick={checks.reload}>Retry loading chat searches</button>}
    {checks.data?.map(row => <PaperCheck row={row} key={row.id} opened={run === row.id}
      checking={search.checking === row.id} disabled={asking || !!search.pending} check={choice => void check(row, choice)}/>)}
    {(visible.length > 0 || years) && <div className="x-tri__bar">
      <YearFilter value={years} change={next => {rows.clear(); setYears(next);}}/>
      <span className="x-keys"><kbd>J</kbd><kbd>K</kbd> move <kbd>A</kbd> add <kbd>X</kbd> not now</span>
    </div>}
    <div className="x-list" role="grid" aria-label="Papers to add">
      {[...groups].map(([key,{kind, items}]) => {
        const origin = items[0]?.origin;
        return <section className="x-grp" data-g={kind} key={key}>
          <h3 className="x-grp__h">
            {kind === 'chat' ? <>Because a chat searched the web{origin?.chat_id && origin.chat_title && <> · <button type="button" className="x-a" onClick={() => go('chats', {c:origin.chat_id ?? undefined})}>«{origin.chat_title}»</button></>}</>
              : 'From your library'}
            <span className="tnum">{items.length}</span>
          </h3>
          {items.map(item => <Paper key={item.id} row={rows.row(item.id)} item={item} open={sel === item.id} added={imports.get(item.work.id)} busy={busy.has(item.work.id) || !!item.importing}
            add={() => void request([item])} skip={() => void skip([item])}/>)}
        </section>;
      })}
      {results.loading && !results.data && !results.error && <AnimalLoader size="panel" label="Loading results…"/>}
      {results.error && <p role="alert">{results.error.message}<button type="button" className="btn ghost sm" onClick={results.reload}>Retry</button></p>}
      <div ref={results.marker} style={{height:1}} aria-hidden="true"/>
      {!results.loading && !results.error && !results.cursor && !visible.length && !checks.data?.length &&
        <div className="empty"><div className="empty__art" aria-hidden="true"/><h3>Nothing waiting</h3><p>Papers that a chat finds on the web wait here until you add them or skip them.</p></div>}
    </div>
    {years && undated > 0 && <button type="button" className="b54-more" style={{marginTop:12}} onClick={() => {rows.clear(); setYears(undefined);}}>
      {labelYears(years)} is on. {undated} {undated === 1 ? 'result has no date and is' : 'results have no date and are'} shown last
    </button>}
    <SelectionBar count={rows.selected.size} onClose={rows.clear}>
      <button type="button" className="btn fill sm" disabled={!canChange || asking} onClick={() => void request(selected)}>Add</button>
      <button type="button" className="btn ghost sm" disabled={!canChange || asking} onClick={() => void skip(selected)}>Not now</button>
    </SelectionBar>
  </div></div>;
}
