import { useEffect, useMemo, useRef, useState } from 'react';
import { get, go, invalidate, report, send, toast, useData } from '../core';
import type { KbContinue, KbFinding, KbFindings, KbFunnelRun, KbSearch, KbTopics } from '../types';

/** The sidebar counts new papers by the same list that Explore shows. */
export const topicsOf = async (archived = false) => (await get<KbTopics>('/kb/explore/topics', { archived })).items;

export type Group = 'search' | 'chat' | 'wiki' | 'library';
export const running = ({state}: Pick<KbSearch,'state'>) => state === 'running' || state === 'queued';
export function reason(item: KbFinding): Group {
  return item.origin.kind === 'wiki_gap' ? 'wiki' : item.origin.kind;
}
type Load = (cursor?:string) => Promise<KbFindings>;
const loadFrom = (run_id?:string):Load => async cursor => {
  const page = await get<KbFindings>('/kb/explore/findings', {cursor, limit:36, run_id});
  // The endpoint also returns dismissed works and papers already added. A page
  // of those is valid, an empty page in a continuation is not.
  if ((cursor || page.next_cursor) && (!page.groups.some(group => group.findings.length)
      || cursor === page.next_cursor)) {
    throw new Error('Could not load all findings. Try again.');
  }
  return page;
};
function collect(page?: KbFindings) {
  return page?.groups.flatMap(group => group.findings).filter(item => item.state !== 'dismissed' && !item.material_id) ?? [];
}

export type DecisionChoice = NonNullable<KbContinue['decision_choice']>;
export type Recent = Pick<KbSearch,'id'|'query'|'state'|'checkpoint_id'|'checkpoint_revision'>;
/** What a paused search continues from. */
export const resumable = ({id, query, state, checkpoint}: KbFunnelRun): Recent => ({
  id, query, state, checkpoint_id:checkpoint?.id ?? null, checkpoint_revision:checkpoint?.revision ?? null,
});
type RecentPage = {items:Array<Recent>; next_id:string | null};
const recent = (after_id?:string) => get<RecentPage>('/kb/paper/explore/searches', {after_id, limit:36});

type Prefix<Page,Item> = {first:Page; items:Array<Item>; cursor: string | null; depth:number};
function usePages<Page, Item extends {id:string}>(key:string | null, read:(cursor?:string)=>Promise<Page>,
    rows:(page:Page)=>Array<Item>, after:(page:Page)=>string|null) {
  // Refresh a search atomically at its current depth. Never publish just the
  // first page in the middle of a longer list.
  const depth = useRef(1);
  const first = useData<Prefix<Page,Item>>(key, async () => {
    const data = await read();
    const combined = new Map(rows(data).map(item => [item.id,item]));
    let cursor = after(data);
    let count = 1;
    while (cursor && count < depth.current) {
      const page = await read(cursor);
      for (const item of rows(page)) {combined.set(item.id,item);}
      cursor = after(page);
      count++;
    }
    return {first:data,items:[...combined.values()],cursor,depth:count};
  });
  const [extra, set] = useState<Prefix<Page,Item>>();
  const [failure, fail] = useState<{first:Page; error:Error}>();
  const error = failure && failure.first === first.data?.first ? failure.error : undefined;
  const marker = useRef<HTMLDivElement>(null);
  const current = first.data && first.data.first === extra?.first ? extra : first.data;
  const items = current?.items ?? [];
  const cursor = current?.cursor;
  useEffect(() => {
    const el = marker.current;
    if (!current || !el || !cursor || first.loading || error) {return;}
    const data = current.first;
    let active = true;
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(e => e.isIntersecting)) {return;}
      observer.disconnect();
      void read(cursor).then(page => {
        if (!active) {return;}
        const before = current.items;
        const known = new Set(before.map(f => f.id));
        depth.current = current.depth + 1;
        set({first:data, items:[...before, ...rows(page).filter(f => !known.has(f.id))], cursor:after(page),depth:depth.current});
      }, (error_:unknown) => {
        if (active) {fail({first:data, error:error_ instanceof Error ? error_ : new Error('Could not load more results.')});}
      });
    }, {rootMargin:'240px 0px'});
    observer.observe(el);
    return () => { observer.disconnect(); active = false; };
  }, [cursor, first.data, first.loading, current, error, read, rows, after]);
  return {items, cursor, marker, data:current?.first, loading:first.loading, error:first.error || error,
    reload: () => {fail(undefined); first.reload();}};
}

const afterResults = (page:KbFindings) => page.next_cursor;
const afterSearches = (page:RecentPage) => page.next_id;
const searchRows = (page:RecentPage) => page.items;

/** Papers waiting for a decision: all of them, or those of one search. */
export function useFindings(run?:string) {
  const load = useMemo(() => loadFrom(run),[run]);
  const page = usePages('explore:results' + (run ? ':' + run : ''), load, collect, afterResults);
  const [totals, setTotals] = useState<{first:KbFindings; counts:KbFindings['origin_counts']}>();
  const revision = useRef(0);
  const counts = totals?.first === page.data ? totals?.counts ?? page.data?.origin_counts : page.data?.origin_counts;
  function recount() {
    const first = page.data;
    if (!page.cursor || !first) {return;}
    // A work may also occur in unloaded groups. Only ask for totals, leaving
    // mounted rows, pagination and selection untouched.
    const request = ++revision.current;
    void get<KbFindings>('/kb/explore/findings',{limit:1, run_id:run}).then(result => {
      if (request === revision.current) {setTotals({first,counts:result.origin_counts});}
    },report);
  }
  async function all(signal:AbortSignal) {
    if (page.loading || !page.data) {throw new Error('Wait for the results to load.');}
    if (page.error) {throw page.error;}
    const fresh = revision.current && page.cursor ? await load() : undefined;
    const items = fresh ? collect(fresh) : [...page.items];
    const expected = fresh?.origin_counts ?? counts;
    const ids = new Set(items.map(item => item.id));
    const seen = new Set<string>();
    let cursor = fresh ? fresh.next_cursor : page.cursor;
    const changed = 'Explore results changed. Reload and try again.';
    while (cursor) {
      signal.throwIfAborted();
      if (seen.has(cursor)) {throw new Error(changed);}
      seen.add(cursor);
      const next = await load(cursor);
      signal.throwIfAborted();
      for (const [key,count] of Object.entries(expected ?? {})) {
        if (next.origin_counts?.[key] !== count) {throw new Error(changed);}
      }
      for (const item of collect(next)) {
        if (ids.has(item.id)) {throw new Error(changed);}
        ids.add(item.id);
        items.push(item);
      }
      cursor = next.next_cursor;
    }
    if (ids.size !== items.length || (page.cursor && expected?.all !== undefined && items.filter(item => !item.importing).length !== expected.all)) {
      throw new Error(changed);
    }
    return items;
  }
  return {...page, counts, all, recount};
}

const waiting = 'explore:results:count';
/** How many papers found by chats wait for a decision. Only the totals are asked for. */
export const useWaiting = () => useData(waiting, async () => (await get<KbFindings>('/kb/explore/findings', {limit:1})).origin_counts?.chat ?? 0);
export const recountWaiting = () => invalidate(waiting);

/** Why a search stopped before its end, in words that say what helps. */
export function stopHint(reason: KbFunnelRun['stop_reason']) {
  switch (reason) {
    case 'decision_model_required': case 'agent_required': return 'Choose a model to check these papers.';
    case 'agent_limit': return 'The usage limit of your model is reached. Choose another one in the message field, then continue.';
    case 'agent_failed': return 'Your model did not answer. Continue, or choose another one in the message field first.';
    case 'needs_check': return 'Papers are ready to check.';
    case 'openalex_daily_limit': return 'Daily search limit reached. Try again tomorrow.';
    case 'provider_unavailable': return 'Search service unavailable. Try again later.';
    case 'budget': return 'Search budget reached.';
    default: return '';
  }
}

/** `watched` is a search shown on the page that the list of recent ones may not hold. */
export function useSearch(watched?: Pick<KbSearch,'id'|'query'|'state'>) {
  const searches = usePages('explore:recent', recent, searchRows, afterSearches);
  const [job, set] = useState<KbFunnelRun>();
  const [beginning, start] = useState('');
  const active = job && running(job) ? job : watched && running(watched) ? watched : searches.items.find(running);
  const [failed, fail] = useState<string>();
  const locked = useRef(false);
  // A check that was continued here shows its own choice of model.
  const resumed = useRef<string>();
  function update(next: KbFunnelRun) {
    set(next);
    if (!running(next)) {
      invalidate('explore:results');
      invalidate('explore:recent');
      invalidate('explore:checks:');
      invalidate('explore:run:');
      const continued = resumed.current && resumed.current === next.id;
      if (continued) {
        invalidate('decisions');
        invalidate('settings:privacy');
      }
      invalidate('notifications');
      if (next.state === 'paused' || next.state === 'error') {
        const models = next.stop_reason === 'decision_model_required' || next.stop_reason === 'agent_required';
        const status = next.state === 'paused' ? 'Search paused' : 'Search failed';
        const hint = stopHint(next.stop_reason);
        if (next.stop_reason !== 'user_pause') {toast(hint ? status + ' · ' + hint : status, 'error', models && !(continued && next.stop_reason === 'decision_model_required') ? {label:'Settings', onClick:() => go('settings', {tab:'models', row:'decisions'})} : undefined);}
      }
    }
  }
  useEffect(() => {
    if (!active || active.id === failed || (job && active.id === job.id && !running(job))) {return;}
    let live = true;
    const id = setTimeout(() => {
      void get<KbFunnelRun>('/kb/explore/runs/' + active.id).then(result => {
        if (live) {update(result);}
      }, (error:unknown) => { if (live) { fail(active.id); report(error); } });
    }, 1500);
    return () => { live = false; clearTimeout(id); };
  }, [active, failed, job]);

  async function run(query: string, pageId?: string, resume?:Recent, choice?:DecisionChoice) {
    if (locked.current || !query) {return;}
    locked.current = true;
    fail(undefined);
    start(query);
    try {
      if (resume && (resume.state !== 'paused' || !resume.checkpoint_id || resume.checkpoint_revision === null)) {
        throw new Error('This search changed. Check the latest results.');
      }
      resumed.current = resume?.id;
      const next = resume ? await send<KbFunnelRun>('POST', '/kb/explore/runs/' + resume.id + '/continue',
        {checkpoint_id:resume.checkpoint_id, revision:resume.checkpoint_revision, ...(choice && {decision_choice:choice})}) :
        await send<KbFunnelRun>('POST', '/kb/explore/runs',
          {query, channels:['search'], origin:pageId ? {kind:'wiki_gap', page_id:pageId} : undefined});
      update(next);
      if (running(next)) {invalidate('explore:recent');}
      return next;
    } catch (error) { invalidate('explore:checks:'); invalidate('explore:run:'); report(error); }
    finally { start(''); locked.current = false; }
  }
  async function pause(id:string) {
    try { update(await send<KbFunnelRun>('POST', '/kb/explore/runs/' + id + '/pause')); }
    catch (error) { invalidate('explore:run:'); report(error); }
  }
  return { pause, searches:searches.items, history:searches, run, checking:active?.id, pending:beginning || (active && active.id !== failed ? active.query : ''), job };
}
