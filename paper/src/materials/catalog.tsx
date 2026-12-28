import { AnimalLoader } from '../shared/AnimalLoader';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { get, useData } from '../core';
import { label, quantity, shortMonth } from './labels';
import { issueLabel, kindInfo, paperKind } from './reference';
import type { Model } from './reference';
import type { KbFolder, KbMaterialSummary } from '../types';
import type { Named } from './actions';

export type State = 'ready' | 'processing' | 'attention' | 'failed';
export type Issue = 'paused' | 'interrupted' | 'ingest_failed' | 'changed' | 'ocr' | 'failed';
export type Counts = Partial<Record<Issue | 'processing',number>>;
export type Material = Pick<KbMaterialSummary, 'id' | 'title' | 'kind' | 'created_at' | 'folder_id' | 'folder_name'> & {
  key: string;
  status: State;
  by: string | null;
  source: string | null;
  year: number | null;
  year_end?: number | null;
  month?: number | null;
  day?: number | null;
  guess?: boolean;
  publication_source?: string | null;
  issue?: Issue | null;
  job_id?: string | null;
  position?: number | null;
  size: number | null;
  count: number;
  pages: number | null;
  duration: number | null;
  read: number | null;
  wiki: number;
  progress: number | null;
  step: string | null;
};
export type Stats = Record<State | 'total' | 'finished' | 'cited', number> & {updated: string | null};
export type Page<T> = {items: Array<T>; more: boolean; total?: number; counts?: Counts; unknown_count?: number | null};
export const catalog = '/kb/paper/materials';
export const INBOX = 'fld-inbox';
type Source<T> = (after?: T) => Promise<Page<T>>;

// On refresh re-read the visible range before publishing any part of the new
// snapshot. Replaying its cursors avoids orphaned tails, duplicates and gaps.
export function usePages<T extends {id: string}>(key: string, load: Source<T>, loadingLabel?: string) {
  const extent = useRef({key,size:0});
  const first = useData(key, async () => {
    const count = extent.current.key === key ? extent.current.size : 0;
    const head = await load();
    if (!head.more || head.items.length >= count) {return head;}
    const rows = new Map(head.items.map(item => [item.id,item]));
    let cursor = head;
    while (cursor.more && rows.size < count && extent.current.key===key) {
      const last = cursor.items.at(-1);
      if (!last) {throw new Error('Couldn’t refresh the list.');}
      cursor = await load(last);
      const previous = rows.size;
      for (const item of cursor.items) {rows.set(item.id,item);}
      if (rows.size===previous && cursor.more) {throw new Error('Couldn’t refresh the list.');}
    }
    return {...head,items:[...rows.values()],more:cursor.more};
  });
  const [tail, setTail] = useState<{root: Page<T>; page: Page<T>}>();
  const [issue, setIssue] = useState<{root: Page<T>; message: string}>();
  const pending = useRef<Page<T>>();
  const [fetching, setFetching] = useState<Page<T>>();
  const root = first.data;
  const current = useRef(root);

  const page = root && tail?.root === root ? tail.page : root;
  const items = useMemo(() => page?.items ?? [], [page]);
  const next = useRef(load);
  useLayoutEffect(() => {
    extent.current={key,size:items.length};
    current.current = root;
    next.current = load;
    return () => {current.current = undefined;};
  }, [root, load, key, items.length]);
  const more = useCallback(() => {
    const last = page?.items.at(-1);
    if (!root || current.current !== root || !page?.more || !last || pending.current === root) {return;}
    pending.current = root;
    setFetching(root);
    setIssue(undefined);
    void next.current(last).then(result => {
      if (current.current !== root) {return;}
      const ids = new Set(page.items.map(row => row.id));
      const rows = result.items.filter(row => !ids.has(row.id));
      if (result.more && !rows.length) {throw new Error('Couldn’t load the next page.');}
      setTail({root, page: {items: [...page.items, ...rows], more: result.more}});
    }).catch((error: unknown) => {
      if (current.current === root) {setIssue({root, message: error instanceof Error ? error.message : 'Couldn’t load more.'});}
    }).finally(() => {
      if (pending.current === root) {
        pending.current = undefined;
        setFetching(undefined);
      }
    });
  }, [page, root]);
  const issueText = issue && issue.root === root ? issue.message : null;
  const footer = first.error || issueText
    ? <p className="t-meta" role="alert">{first.error?.message ?? issueText} <button type="button" className="lnk" onClick={first.error ? first.reload : more}>Try again</button></p>
    : first.loading && loadingLabel ? <AnimalLoader size="panel" label={loadingLabel}/>
    : page?.more ? <>
      <NextPage onVisible={more}/>
      {fetching === root && <span className="t-meta" role="status"><AnimalLoader size="inline"/> Loading more…</span>}
    </> : null;
  return {items, root, hasMore: !!page?.more, footer, loading: first.loading, failed: !!first.error, reload: first.reload};
}

// Keep the scroll cursor separate. Select All only retains the names and IDs
// used by Finder actions, even when the remaining result spans many pages.
export async function collectMaterials(items: Array<Material>, signal: AbortSignal,
  load: (after: Material, limit: number) => Promise<Page<Material>>) {
  const found = new Map<string, Named>();
  const incomplete = 'Couldn’t select all materials. Try again.';
  let page: Page<Material> = {items, more: true};
  for (;;) {
    signal.throwIfAborted();
    const last = page.items.at(-1);
    if (!last || typeof page.more !== 'boolean') {throw new Error(incomplete);}
    for (const {id, title, folder_id} of page.items) {
      if (!id || found.has(id)) {throw new Error(incomplete);}
      found.set(id, {id, title, folder_id});
    }
    if (!page.more) {return found;}
    page = await load(last, 80);
  }
}

function NextPage({onVisible}: {onVisible: () => void}) {
  const marker = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) {onVisible();}
    }, {rootMargin: '220px 0px'});
    if (marker.current) {observer.observe(marker.current);}
    return () => observer.disconnect();
  }, [onVisible]);
  return <div ref={marker} aria-hidden="true" style={{height: 1}} />;
}

/** A list that stays on screen keeps a cache of its own, so a picker opened over it still reads fresh folders. */
export function useFolders(q = '', cache = 'folders:paper:') {
  return usePages<KbFolder>(cache + q, async after => {
    const rank = after?.id === INBOX ? 0 : after?.id === 'fld-explore' ? 1 : after?.system ? 2 : 3;
    const rows = await get<Array<KbFolder>>('/kb/folders', {
      limit: 41, q: q || undefined, after_key: after?.name, after_id: after?.id, after_rank: after ? rank : undefined,
    });
    return {items: rows.slice(0, 40), more: rows.length > 40};
  }, 'Loading folders…');
}

export function useFolder(id: string | undefined, folders: Array<KbFolder>) {
  const found = folders.find(x => x.id === id);
  const {data} = useData(id && !found ? 'folders:paper:id/' + id : null,
    () => get<Array<KbFolder>>('/kb/folders', {id}));
  return found ?? data?.[0];
}

export function useDelayed(value: string) {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    if (value === settled) {return;}
    const timer = window.setTimeout(() => setSettled(value), 85);
    return () => clearTimeout(timer);
  }, [value, settled]);
  return settled;
}

export function kindOf(row: Material) { return kindInfo(paperKind(row)); }
export function present(item: Material): Model {
  return {
    ...item, kind: paperKind(item), dateLabel: catalogDate(item),
    by: item.by || '', venue: item.source || '', size: sizeOf(item),
    progress: item.progress === null ? null : item.progress / 100,
  };
}
export function bytes(n: number) {
  if (n >= 1024 ** 3) {return (n / 1024 ** 3).toFixed(1) + label(' GB',' ГБ');}
  if (n >= 1024 ** 2) {return (n / 1024 ** 2).toFixed(1) + label(' MB',' МБ');}
  return n < 1024 ? n+label(' B',' Б') : Math.round(n / 1024)+label(' KB',' КБ');
}
export function sizeOf(row: Material) {
  if (row.duration) {return Math.ceil(row.duration / 60_000)+label(' min',' мин');}
  if (row.pages) {return quantity(row.pages,paperKind(row)==='slides'?'slide':'page');}
  if (row.size) {return bytes(row.size);}
  return row.count ? quantity(row.count,'fragment') : '—';
}
export function catalogDate({year, year_end, month, day, guess}:Material) {
  if (!year) {return '';}
  const date = year_end && year_end > year ? year+'–'+year_end : [
    day, month && shortMonth(month), year,
  ].filter(Boolean).join(' ');
  return (guess ? label('about ','около ') : '')+date;
}

export function stageLabel(row: Material) {
  if (row.issue || row.status==='failed' || row.status==='attention') {return issueLabel(row);}
  if (row.status === 'ready') {return 'Ready';}
  if (!row.step) {return 'Reading';}
  const step = row.step.replaceAll('_', ' ');
  return step.slice(0, 1).toUpperCase() + step.slice(1);
}
