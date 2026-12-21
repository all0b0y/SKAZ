import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Dialog, get, go, Icon, invalidate, report, SelectionBar, send, Side, toast, useData, useFinder, useLook, useRoute } from '../core';
import { AnimalLoader } from '../shared/AnimalLoader';
import type { KbAreaMap, KbDiscussion, KbFinding, KbFindingImported, KbMentions, KbPublicationDate, KbScienceSettings } from '../types';
import { YearFilter, dateWindow, labelYears } from '../shared/YearFilter';
import type { Years } from '../shared/YearFilter';
import { ArticleDetail } from './ArticleDetail';
import { Publication } from './Publication';
import { Chart } from './Radar';
import { reason, running, useFindings, useSearch } from './data';
import { PaperCheck, usePaperChecks } from './ChatPapers';
import type { DecisionChoice, Group, Recent } from './data';

import { clamp } from '../reference/core';
import { filters } from './reference';
type Action = {query: string; pageId?: string; recentId?:string | Recent; choice?:DecisionChoice} | {add: Array<KbFinding>; scope?:object};
type Filter = (typeof filters)[number][0];

const findingPath = (f: KbFinding) => '/kb/explore/findings/' + encodeURIComponent(f.id);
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

async function ask(f: KbFinding) {
  try {
    const discussion = await send<KbDiscussion>('POST', findingPath(f) + '/discuss');
    invalidate('chats');
    go('chats', {c:discussion.chat_id, prompt:'Что нового в статье «' + f.work.title + '» по сравнению с моей библиотекой?'});
  } catch (error) { report(error); }
}

// r053-paper/src/js/explore.js, rowHTML. Mount the folded abstract only when requested.
function Paper({item, open, added, busy, add, skip, row}: {
  item:KbFinding; open:boolean; added?:string; busy:boolean; add:()=>void; skip:()=>void;
  row:ReturnType<ReturnType<typeof useFinder>['row']>;
}) {
  const x = item.work;
  const links = [...item.wiki_refs, ...item.cites_materials];
  const why = item.origin.note || item.reason;
  return <div className={'x-row x54-r' + (open ? ' is-open' : '') + (added ? ' is-added' : '')} data-id={item.id} role="row" aria-selected={open || row['aria-selected'] === true}>
    <Publication materialId={item.material_id ?? undefined} findingId={item.id} publication={x.publication} title={x.title} createdAt={item.created_at}/>
    <button type="button" className="x-row__main" data-act="x-sel" data-id={item.id} aria-expanded={open} {...row}>
      <span className="x-row__t"><b>{x.title}</b><span className="w">{why}</span></span>
    </button>
    <span className="x-row__acts">{added || busy ? <span className="mst" data-tone="accent"><i aria-hidden="true"/>{busy ? 'Adding…' : added}</span> :
      <><button type="button" className="btn sm" data-act="x-add" data-id={item.id} onClick={add}>Add</button>
        <button type="button" className="btn ghost sm" data-act="x-skip" data-id={item.id} onClick={skip}>Not now</button></>}</span>
    <div className="x-row__fold"><div>{open && <ArticleDetail work={x} id={item.id}
      summary={item.new_line || x.abstract || item.theses[0]?.text || why} readUrl={item.read_url}>
        {!!links.length && <span className="x-conn">Connects to</span>}
        {links.map((link, index) => <span className="x-link" key={index}><span className="t">{link.title}</span></span>)}
        <span className="sp"/>
        <button type="button" className="btn ghost sm" data-act="x-ask" data-id={item.id} onClick={() => void ask(item)}>Ask about it</button>
    </ArticleDetail>}</div></div>
  </div>;
}

function Suggestions({run}: {run:(text:string)=>void}) {
  const map = useData('explore:map', () => get<KbAreaMap>('/kb/explore/map'));
  const hints = useData('explore:hints', () => get<KbMentions>('/kb/paper/mentions', {limit:4}));
  const suggestions = [
    ...(map.data?.worth_closing ?? []).slice(0, 1).map(a => ({q:a.name, from:a.gap_reason || 'from your wiki'})),
    ...(hints.data?.chats ?? []).slice(0, 1).map(c => ({q:c.title, from:'your chat «' + c.title + '»'})),
    ...(hints.data?.pages ?? []).filter(p => p.kind === 'concept').map(p => ({q:p.title, from:'from your wiki'})),
  ].filter(x => x.q.length <= 300).slice(0, 3);
  return <div className="x-try">{!!suggestions.length && <span className="x-try__k">Try</span>}
    {suggestions.map((t, i) => <button type="button" className="x-try__b" key={i} data-act="x-try" onClick={() => run(t.q)}><b>{t.q}</b><small>{t.from}</small></button>)}
  </div>;
}

function useCurrent<T>(value:T) {
  const latest = useRef(value);
  useLayoutEffect(() => { latest.current = value; }, [value]);
  return latest;
}

export default function Explore() {
  const {p} = useRoute();
  const calm = useLook().motion === 'calm';
  const results = useFindings();
  const checks = usePaperChecks(p.run);
  const search = useSearch(checks.data?.find(running));
  const input = useRef<HTMLInputElement>(null);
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
  const groups = groupFindings(results.items,filter,hidden,years,revisions);
  const names = new Map(search.searches.map(s => [s.id, s.query]));
  const visible = [...groups.values()].flatMap(g => g.items);
  const undated = visible.filter(item => !item.work.publication.year).length;
  const byId = new Map(visible.map(item => [item.id,item]));
  const ids = visible.map(x => x.id);
  const scope = useMemo(() => ({first:results.data,filter,hidden,imports,years,revisions,loading:results.loading,error:results.error}),
    [results.data,filter,hidden,imports,years,revisions,results.loading,results.error]);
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
      const all = groupFindings(await results.all(signal),filter,hidden,years,revisions);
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
  const counts = results.counts;
  function count(kind:Filter) {
    const key = kind === 'wiki' ? 'wiki_gap' : kind;
    const matches = (item:KbFinding) => kind === 'all' || reason(item) === kind;
    if (results.cursor && counts?.[key] !== undefined) {return counts[key];}
    return results.items.filter(f => matches(f) && !f.importing && !hidden.has(f.work.id) && !added.has(f.id)).length;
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
  async function undo(items:Array<KbFinding>) {
    const {done,error} = await changeWorks(items,'restore');
    setHidden(before => {
      const next = new Set(before);
      done.forEach(f => next.delete(f.work.id));
      return next;
    });
    if (done.length) {results.recount();}
    if (error) {report(error);}
  }
  async function skip(items:Array<KbFinding>) {
    if (rows.isPending()) {report('Wait for the selection to finish.'); return;}
    if (!canSubmit(items)) {
      report('Remove unavailable papers from the selection first.');
      return;
    }
    const targets = [...distinctWorks(items).values()];
    targets.forEach(item => pending.current.add(item.work.id));
    rows.clear();
    try {
      const {done,error} = await changeWorks(targets,'dismiss');
      if (done.length) {
        const works = new Set(done.map(f => f.work.id));
        setHidden(before => new Set([...before, ...works]));
        results.recount();
        select(id => id && works.has(byId.get(id)?.work.id ?? '') ? undefined : id);
        toast(error ?? 'Hidden across Explore', error ? 'error' : 'info', {label:'Undo',onClick:() => undo(done)});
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
      if (completed) {results.recount();}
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
      select(undefined);
      show(typeof action.recentId === 'object' ? 'chat' : 'all');
      rows.clear();
      if (typeof action.recentId !== 'object') {document.querySelector('.x-tri')?.scrollIntoView({block:'start', behavior:calm ? 'auto' : 'smooth'});}
      await search.run(action.query, action.pageId, action.recentId, action.choice);
    } catch (error) { report(error); }
    finally { wait(false); }
  }
  function run(q:string, pageId?: string, recentId?:string) {
    const query = q.trim();
    if (!query) { input.current?.focus(); return; }
    if (input.current) {input.current.value = query;}
    void request({query, pageId, recentId});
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
  return <>
    <Side><div className="sd-head"><h2>Explore</h2></div>
      <div className="sd-list"><div className="sd-group">Results</div>
        {filters.map(([id, label, icon]) => id === 'search' && filter !== 'search' && !count(id) ? null :
          <button type="button" key={id} className="sd-row" data-act="x-show" data-v={id} aria-current={filter === id || undefined} onClick={() => { show(id); select(undefined); rows.clear(); }}>
            <Icon name={icon}/><span className="t">{label}</span>{!!count(id) && <span className="n">{count(id)}</span>}
          </button>)}
        <div className="sd-group">Recent searches</div>
        {search.searches.map(s => <button type="button" key={s.id} data-act="x-run" className="sd-row" onClick={() => run(s.query, undefined, s.id)}>
          <Icon name="history"/><span className="t">{s.query}</span></button>)}
        {search.history.error ? <button type="button" className="btn ghost sm" onClick={search.history.reload}>
          {search.history.error.message} · Retry</button> : <div ref={search.history.marker} style={{height:1}} aria-hidden="true"/>}
      </div>
      <div className="sd-foot">SKAZ looks for papers only when you search here, a chat searches the web, or a wiki page has an open question.</div>
    </Side>
    <div className="pg"><div className="pg-in x-pg">
      <header className="pg-head"><h1 className="pg-title">Explore</h1>
        <div className="pg-meta"><span>Papers you don’t have yet</span><span><b>{count('all')}</b> waiting</span></div>
      </header>
      {checks.error && <button type="button" className="btn ghost sm" onClick={checks.reload}>Retry loading chat searches</button>}
      {checks.data?.map(row => <PaperCheck row={row} key={row.id} opened={p.run === row.id}
        checking={search.checking === row.id} disabled={authorizing || !!search.pending}
        check={choice=>void request({query:row.query,recentId:row,choice})}/>)}
      <form className="x-search" data-role="x-search" role="search" onSubmit={e => { e.preventDefault(); run(input.current?.value || ''); }}>
        <span className="x-search__k" aria-hidden="true"><Icon name="search"/></span>
        <input ref={input} type="search" name="q" placeholder="Find new sources about…" aria-label="Find new sources about" autoComplete="off" maxLength={300}/>
        <button className="btn fill" type="submit" disabled={authorizing}>Search</button>
      </form>
      <Suggestions run={run}/>
      <Chart findings={visible} added={added} sel={sel} select={id => choose(id,true)} dates={dates}/>
      <div className="x-tri">
        <div className="x-tri__bar"><h2>Results</h2>
          <YearFilter value={years} change={next => {rows.clear(); setYears(next);}}/>
          <span className="x-keys"><kbd>J</kbd><kbd>K</kbd> move <kbd>A</kbd> add <kbd>X</kbd> not now</span></div>
        <div className="x-list" role="grid" aria-label="Papers to add">
          {search.pending && !checks.data?.some(row => row.id === search.checking) ? <section className="x-grp" role="status">
            <h3 className="x-grp__h"><AnimalLoader size="inline"/>Searching for <b>«{search.pending}»</b>…</h3>
          </section> : !search.pending && results.loading && !results.data && !results.error && <AnimalLoader size="panel" label="Loading results…"/>}
          {[...groups].map(([key,{kind, items}]) => {
            const first = items[0];
            if (!first) {return null;}
            const origin = first.origin;
            return <section className="x-grp" data-g={kind} key={key}>
              <h3 className="x-grp__h">
                {kind === 'search' && <>Because you searched {names.get(first.run_id) && <b>«{names.get(first.run_id)}»</b>}</>}
                {kind === 'chat' && <>Because a chat searched the web{origin.chat_id && origin.chat_title && <> · <button type="button" className="x-a" onClick={() => go('chats', {c:origin.chat_id ?? undefined})}>«{origin.chat_title}»</button></>}</>}
                {kind === 'wiki' && 'Fills a gap in your wiki'}
                {kind === 'library' && 'From your library'}
                <span className="tnum">{items.length}</span>
              </h3>
              {items.map(item => <Paper key={item.id} row={rows.row(item.id)} item={item} open={sel === item.id} added={imports.get(item.work.id)} busy={busy.has(item.work.id) || !!item.importing}
                add={() => void request({add:[item]})} skip={() => void skip([item])}/>)}
            </section>;
          })}
          {results.error && <p role="alert">{results.error.message}<button type="button" className="btn ghost sm" onClick={results.reload}>Retry</button></p>}
          {!results.loading && !results.error && !visible.length && !checks.data?.length && !search.pending &&
            <div className="empty"><div className="empty__art" aria-hidden="true"/><h3>Nothing waiting</h3><p>Search above, or ask a chat to look on the web. Papers you skip don’t come back.</p></div>}
          <div ref={results.marker} style={{height:1}} aria-hidden="true"/>
        </div>
        {years && undated > 0 && <button type="button" className="b54-more" style={{marginTop:12}}
          onClick={() => {rows.clear(); setYears(undefined);}}>
          {labelYears(years)} is on. {undated} {undated === 1 ? 'result has no date and is' : 'results have no date and are'} shown last
        </button>}
      </div>
    </div></div>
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
