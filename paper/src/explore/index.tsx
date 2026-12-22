import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Dialog, get, go, Icon, invalidate, report, SelectionBar, send, Side, toast, useData, useFinder, useLook, useRoute } from '../core';
import { AnimalLoader } from '../shared/AnimalLoader';
import type { KbFinding, KbFindingImported, KbFunnelRun, KbPublicationDate, KbScienceSettings } from '../types';
import { YearFilter, dateWindow, labelYears } from '../shared/YearFilter';
import type { Years } from '../shared/YearFilter';
import { Figure, Strip } from '../shell/Strip';
import { clearGoal, Goal } from './Goal';
import { findingPath, Paper, Suggestions } from './Paper';
import { brief } from './progress';
import { Chart } from './Radar';
import { reason, resumable, running, useFindings, useSearch } from './data';
import { PaperCheck, usePaperChecks } from './ChatPapers';
import type { DecisionChoice, Group, Recent } from './data';
import { Thread } from './Thread';

import { clamp } from '../reference/core';
import { filters } from './reference';
import './explore.css';
type Action = {query: string; pageId?: string; resume?:Recent; choice?:DecisionChoice} | {add: Array<KbFinding>; scope?:object};
type Filter = (typeof filters)[number][0];

function distinctWorks(items:Array<KbFinding>) {
  const works = new Map<string,KbFinding>();
  for (const item of items) {
    if (!works.has(item.work.id)) {works.set(item.work.id,item);}
  }
  return works;
}
function groupFindings(items:Array<KbFinding>, filter:Filter, hidden:ReadonlySet<string>, years:Years|undefined,
    revisions: ReadonlyMap<string,KbPublicationDate>) {
  const groups = new Map<string, { kind:Group; items:Array<KbFinding> }>();
  const undated = new Map<string, { kind:Group; items:Array<KbFinding> }>();
  for (const kind of ['search','chat','wiki','library'] as const) {
    if (filter !== 'all' && filter !== kind) {continue;}
    for (const item of items) {
      if (hidden.has(item.work.id) || reason(item) !== kind) {continue;}
      const key = kind + ':' + (kind === 'search' ? item.run_id : kind === 'chat' ? item.origin.chat_id || item.run_id : '');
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

export default function Explore() {
  const route = useRoute();
  const {p} = route;
  const calm = useLook().motion === 'calm';
  // A search opens as a thread. A chat's search belongs to its chat and opens in the list instead.
  const thread = p.tab === 'chat' ? undefined : p.run;
  const [map, showMap] = useState(false);
  const everything = useFindings();
  const found = useFindings(thread, !thread);
  const results = thread ? found : everything;
  const checks = usePaperChecks(thread ? undefined : p.run);
  const saved = useData(thread ? 'explore:run:' + thread : null, () => get<KbFunnelRun>('/kb/explore/runs/' + thread));
  const search = useSearch(checks.data?.find(running) ?? saved.data);
  const work = thread && search.job?.id === thread ? search.job : saved.data;
  const query = work?.query ?? search.searches.find(row => row.id === thread)?.query ?? '';
  // Papers join the thread while the agent still compares the rest.
  const news = work?.counters.new;
  const reloadFound = found.reload;
  const lastNews = useRef(news);
  useEffect(() => {
    if (news && lastNews.current !== undefined && lastNews.current !== news) {reloadFound();}
    lastNews.current = news;
  }, [news, reloadFound]);
  const routeFilter = filters.find(([id]) => id === p.tab)?.[0];
  const [lastRoute, rememberRoute] = useState(routeFilter);
  const [filter, show] = useState<Filter>(routeFilter ?? 'all');
  const [years, setYears] = useState<Years>();
  const dates = useMemo(() => years && dateWindow(years),[years]);
  const [revisions, revise] = useState(new Map<string,KbPublicationDate>());
  const [sel, select] = useState<string>();
  // A link from chat must not paint the previously selected paper under a new tab.
  if (routeFilter !== lastRoute) {
    rememberRoute(routeFilter);
    if (routeFilter) { show(routeFilter); select(undefined); }
  }
  const [imports, setImports] = useState(new Map<string,string>());
  // Another search opens with nothing selected in it.
  const [lastThread, rememberThread] = useState(thread);
  if (lastThread !== thread) {
    rememberThread(thread);
    select(undefined);
  }
  const added = new Set(results.items.filter(f => imports.has(f.work.id)).map(f => f.id));
  const [hidden, setHidden] = useState(new Set<string>());
  const [busy, setBusy] = useState(new Set<string>());
  const [consent, setConsent] = useState<Action>();
  const [authorizing, wait] = useState(false);
  const sent = useRef('');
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
  const shown:Filter = thread ? 'all' : filter;
  const groups = groupFindings(results.items,shown,hidden,years,revisions);
  const names = new Map(search.searches.map(s => [s.id, s.query]));
  const visible = [...groups.values()].flatMap(g => g.items);
  const undated = visible.filter(item => !item.work.publication.year).length;
  const byId = new Map(visible.map(item => [item.id,item]));
  const ids = visible.map(x => x.id);
  const scope = useMemo(() => ({first:results.data,shown,hidden,imports,years,revisions,loading:results.loading,error:results.error}),
    [results.data,shown,hidden,imports,years,revisions,results.loading,results.error]);
  const latest = useCurrent(scope);
  const place = useRef<object | undefined>(route);
  useLayoutEffect(() => {
    place.current = route;
    return () => {place.current = undefined;};
  }, [route]);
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
      const all = groupFindings(await results.all(signal),shown,hidden,years,revisions);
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
  const counts = everything.counts;
  const waiting = everything.items.filter(f => !f.importing && !hidden.has(f.work.id) && !imports.has(f.work.id));
  function count(kind:Filter) {
    const key = kind === 'wiki' ? 'wiki_gap' : kind;
    const matches = (item:KbFinding) => kind === 'all' || reason(item) === kind;
    if (everything.cursor && counts?.[key] !== undefined) {return counts[key];}
    return waiting.filter(matches).length;
  }
  /** How many of a search's papers still wait. Unknown while the list is only partly loaded. */
  function left(run:string) {
    return everything.cursor ? undefined : waiting.filter(item => item.run_id === run).length || undefined;
  }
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
  const loaded = useCurrent([everything.cursor, found.cursor].join(' '));
  function recount() {
    everything.recount();
    if (thread) {found.recount();}
  }
  async function undo(items:Array<KbFinding>, cursors:string) {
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
  async function request(action:Action, grant = false) {
    if (authorizing) {return;}
    if ('add' in action && rows.isPending()) {report('Wait for the selection to finish.'); return;}
    const stale = () => 'add' in action && ((action.scope ?? scope) !== latest.current || !canSubmit(action.add));
    if (stale()) {setConsent(undefined); report('Explore results changed. Select the papers again.'); return;}
    wait(true);
    try {
      const settings = grant ? await send<KbScienceSettings>('PUT', '/kb/settings/science', {enabled:true, consent:'topics_dois_ids'}) :
        await get<KbScienceSettings>('/kb/settings/science');
      if (stale()) {setConsent(undefined); report('Explore results changed. Select the papers again.'); return;}
      if (!settings.enabled) { setConsent('add' in action ? {...action,scope} : action); return; }
      setConsent(undefined);
      if ('add' in action) { void add(action.add); return; }
      rows.clear();
      const from = place.current;
      const started = await search.run(action.query, action.pageId, action.resume, action.choice);
      if (!started || action.resume) {return;}
      clearGoal();
      // The user may have moved on while the service was starting.
      if (place.current === from) {go('explore', {run:started.id});}
    } catch (error) { report(error); }
    finally { wait(false); }
  }
  function run(q:string, pageId?: string) {
    const query = q.trim();
    if (query) {void request({query, pageId});}
  }
  const shortcuts = useCurrent({ids, sel, visible, added, choose, request, skip, run, rows, selected});
  useEffect(() => {
    if (!p.q || p.q === sent.current) {return;}
    sent.current = p.q;
    shortcuts.current.run(p.q, p.p);
  }, [p.q, p.p, shortcuts]);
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
          if (k === 'a') {void request({add:selected});} else {void skip(selected);}
          return;
        }
        const item = visible[i];
        if (!item || added.has(item.id)) {return;}
        if (k === 'a') { e.preventDefault(); void request({add:[item]}); }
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
  const goal = <Goal key={thread ?? p.q} text={thread ? undefined : p.q} busy={authorizing} run={run}
    pause={work && thread && running(work) ? () => void search.pause(thread) : undefined}/>;
  const list = <>
    {[...groups].map(([key,{kind, items}]) => {
      const first = items[0];
      if (!first) {return null;}
      const origin = first.origin;
      const name = names.get(first.run_id);
      return <section className="x-grp" data-g={kind} key={key}>
        {!thread && <h3 className="x-grp__h">
          {kind === 'search' && <>Because you searched {name && <button type="button" className="x-a" onClick={() => go('explore', {run:first.run_id})}>«{name}»</button>}</>}
          {kind === 'chat' && <>Because a chat searched the web{origin.chat_id && origin.chat_title && <> · <button type="button" className="x-a" onClick={() => go('chats', {c:origin.chat_id ?? undefined})}>«{origin.chat_title}»</button></>}</>}
          {kind === 'wiki' && 'Fills a gap in your wiki'}
          {kind === 'library' && 'From your library'}
          <span className="tnum">{items.length}</span>
        </h3>}
        {items.map(item => <Paper key={item.id} row={rows.row(item.id)} item={item} open={sel === item.id} added={imports.get(item.work.id)} busy={busy.has(item.work.id) || !!item.importing}
          add={() => void request({add:[item]})} skip={() => void skip([item])}/>)}
      </section>;
    })}
    {results.loading && !results.data && !results.error && !search.pending && <AnimalLoader size="panel" label="Loading results…"/>}
    {results.error && <p role="alert">{results.error.message}<button type="button" className="btn ghost sm" onClick={results.reload}>Retry</button></p>}
    <div ref={results.marker} style={{height:1}} aria-hidden="true"/>
  </>;
  const bar = (visible.length > 0 || years) && <div className="x-tri__bar">
    <YearFilter value={years} change={next => {rows.clear(); setYears(next);}}/>
    {!map && <span className="x-keys"><kbd>J</kbd><kbd>K</kbd> move <kbd>A</kbd> add <kbd>X</kbd> not now</span>}
  </div>;
  const dateless = years && undated > 0 && <button type="button" className="b54-more" style={{marginTop:12}}
    onClick={() => {rows.clear(); setYears(undefined);}}>
    {labelYears(years)} is on. {undated} {undated === 1 ? 'result has no date and is' : 'results have no date and are'} shown last
  </button>;
  const chosen = map ? visible.find(item => item.id === sel) : undefined;
  return <>
    <Side><div className="sd-list"><div className="sd-group">Results</div>
        {filters.map(([id, label, icon]) => id === 'search' && filter !== 'search' && !count(id) ? null :
          <button type="button" key={id} className="sd-row" data-act="x-show" data-v={id} aria-current={(!thread && filter === id) || undefined} onClick={() => {
            show(id); select(undefined); rows.clear();
            if (thread) {go('explore');}
          }}>
            <Icon name={icon}/><span className="t">{label}</span>{!!count(id) && <span className="n">{count(id)}</span>}
          </button>)}
        <div className="sd-group">Recent searches</div>
        {search.searches.map(s => {
          const live = search.job?.id === s.id ? search.job : undefined;
          const state = live?.state ?? s.state;
          return <button type="button" key={s.id} data-act="x-run" data-id={s.id} className="sd-row" aria-current={thread === s.id || undefined}
            onClick={() => go('explore', {run:s.id})}>
            {running({state}) ? <AnimalLoader size="icon"/> : <Icon name={state === 'paused' ? 'pause' : 'history'}/>}
            <span className="t">{s.query}</span><span className="n">{running({state}) ? live && brief(live) : state === 'paused' ? 'Paused' : left(s.id)}</span></button>;
        })}
        {search.history.error ? <button type="button" className="btn ghost sm" onClick={search.history.reload}>
          {search.history.error.message} · Retry</button> : <div ref={search.history.marker} style={{height:1}} aria-hidden="true"/>}
        <div className="sd-foot">SKAZ looks for papers only when you search here, a chat searches the web, or a wiki page has an open question.</div>
    </div></Side>
    <Strip section="explore" now={thread ? query || 'Search' : undefined} up={thread ? () => go('explore') : undefined}
      meta={thread ? !!visible.length && <Figure value={visible.length} one="waiting" many="waiting"/>
        : <><Figure value={count('all')} one="waiting" many="waiting"/><span>Papers you don’t have yet</span></>}>
      <span className="seg" role="group" aria-label="View">
        <button type="button" aria-pressed={!map} data-xv="list" onClick={() => showMap(false)}>Papers</button>
        <button type="button" aria-pressed={map} data-xv="map" onClick={() => showMap(true)}>Map</button>
      </span>
    </Strip>
    <div className="x-view" data-thread={!!thread && !map}>
      <div className="pg" key={map ? 'map' : thread ?? 'list'}><div className={'pg-in x-pg' + (thread && !map ? ' x-pg--th' : '')}>
        {map ? <>
          {bar}
          <Chart findings={visible} added={added} sel={sel} select={id => choose(id,false)} dates={dates}/>
          {chosen && <div className="x-list" role="grid" aria-label="The chosen paper"><Paper item={chosen} row={rows.row(chosen.id)} open added={imports.get(chosen.work.id)}
            busy={busy.has(chosen.work.id) || !!chosen.importing} add={() => void request({add:[chosen]})} skip={() => void skip([chosen])}/></div>}
          {dateless}
        </> : thread ? <Thread query={query} run={work} busy={authorizing || !!search.pending}
          resume={choice => {if (work) {void request({query:work.query,resume:resumable(work),choice});}}} again={() => run(query)}
          empty={!visible.length && !results.loading && !results.error}>
          {saved.error && !work && <p role="alert">{saved.error.message}<button type="button" className="btn ghost sm" onClick={saved.reload}>Retry</button></p>}
          {bar}
          <div className="x-list" role="grid" aria-label="Papers to add">{list}</div>
          {dateless}
        </Thread> : <>
          {goal}
          <Suggestions run={run}/>
          {checks.error && <button type="button" className="btn ghost sm" onClick={checks.reload}>Retry loading chat searches</button>}
          {checks.data?.map(row => <PaperCheck row={row} key={row.id} opened={p.run === row.id}
            checking={search.checking === row.id} disabled={authorizing || !!search.pending}
            check={choice=>void request({query:row.query,resume:row,choice})}/>)}
          {bar}
          <div className="x-list" role="grid" aria-label="Papers to add">
            {search.pending && !checks.data?.some(row => row.id === search.checking) && <section className="x-grp" role="status">
              <h3 className="x-grp__h"><AnimalLoader size="inline"/>Searching for {search.checking
                ? <button type="button" className="x-a" onClick={() => go('explore', {run:search.checking})}>«{search.pending}»</button> : <b>«{search.pending}»</b>}…</h3>
            </section>}
            {list}
            {!results.loading && !results.error && !visible.length && !checks.data?.length && !search.pending &&
              <div className="empty"><div className="empty__art" aria-hidden="true"/><h3>Nothing waiting</h3><p>Search above, or ask a chat to look on the web. Papers you skip don’t come back.</p></div>}
          </div>
          {dateless}
        </>}
      </div></div>
      {thread && !map && <div className="x-dock">{goal}</div>}
    </div>
    <SelectionBar count={rows.selected.size} onClose={rows.clear}>
      <button type="button" className="btn fill sm" disabled={!canChange || authorizing} onClick={() => void request({add:selected})}>Add</button>
      <button type="button" className="btn ghost sm" disabled={!canChange || authorizing} onClick={() => void skip(selected)}>Not now</button>
    </SelectionBar>
    {consent && <Dialog title="Allow science search?" onClose={() => setConsent(undefined)}>
      <p>{'query' in consent ? 'Search for «' + consent.query + '»' : 'Add ' + consent.add.map(f => f.work.title).join(', ')}</p>
      <p className="t-meta">SKAZ can send search topics, DOIs and paper IDs to scientific catalogues. Your configured models may be used to compare results.</p>
      <div className="dialog__foot"><button type="button" className="btn ghost" disabled={authorizing} onClick={() => setConsent(undefined)}>Cancel</button>
        <button type="button" className="btn fill" disabled={authorizing} onClick={() => void request(consent,true)}>Allow and continue</button></div>
    </Dialog>}
  </>;
}
