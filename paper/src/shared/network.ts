import { useCallback, useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import type { BridgeApi, BridgeRequest, KbChatSummary } from '../types';
import type { PaperDesktop } from '../../../electron/paperContract';
import { mark } from './metrics';

declare global {
  interface Window { skazPaper: PaperDesktop }
}
export const api: BridgeApi = window.skaz;
export const desktop = window.skazPaper;

export class RequestError extends Error {
  constructor(message: string, public readonly status: number, public readonly code?: string, public readonly errorData?: unknown) {
    super(message);
  }
}
async function request<T>(args: BridgeRequest): Promise<T> {
  const begin = performance.now();
  const result = await api.request<T>(args);
  mark(args.method === 'GET' ? 'read' : 'write', performance.now() - begin);
  if (!result.ok) {throw new RequestError(result.detail, result.status, result.code, result.errorData);}
  return result.data;
}
export function get<T>(path: string, query?: BridgeRequest['query']): Promise<T> {
  return request<T>({method: 'GET', path, query});
}
export function send<T = void>(method: Exclude<BridgeRequest['method'], 'GET'>, path: string, body?: unknown, query?: BridgeRequest['query']): Promise<T> {
  return request<T>({method, path, body, query});
}

export async function bbList(options: {
  search?: string; includeArchived?: boolean; limit: number; offset: number;
}): Promise<{chats: Array<KbChatSummary>; boundChatIds: Array<string>; total: number; incompleteSearch?: boolean}> {
  const req = {op: 'list' as const, ...options};
  if(!api.bbChat){throw new Error('Chat service unavailable.');}
  const reply = await api.bbChat(req);
  if (reply.kind === 'error') {throw new Error(reply.message);}
  if (reply.kind !== 'list') {throw new Error('Expected a list of chats.');}
  const total = 'total' in reply && typeof reply.total === 'number' ? reply.total : reply.chats.length;
  return { chats: reply.chats, boundChatIds: reply.boundChatIds, total,
    ...(reply.incompleteSearch && {incompleteSearch: true}) };
}

type Snapshot<T> = { data: T | undefined; error: Error | null; loading: boolean };
type Load<T> = (source?: 'watch') => Promise<T>;
type IncrementalLoad<T> = (previous: T | undefined, source?: 'watch', error?: Error | null) => Promise<T>;
type Entry = {
  snapshot: Snapshot<unknown>;
  listeners: Map<() => void, Load<unknown>>;
  models?: boolean;
  generation: number;
  refreshing: boolean;
  watchPending?: boolean;
  expires: number;
};
const cache = new Map<string, Entry>();
const empty = {data: undefined, error: null, loading: false};
const pending = {...empty, loading: true};
// A key identifies one response shape. The loader supplies its type even when
// a parallel subscription has already loaded that key.
function current<T>(key: string | null, load: IncrementalLoad<T>): Snapshot<T>;
function current(key: string | null, _load: unknown): Snapshot<unknown> {
  return key === null ? empty : cache.get(key)?.snapshot ?? pending;
}
function notify(entry: Entry, snapshot: Snapshot<unknown>) {
  entry.snapshot = snapshot;
  entry.listeners.forEach((_, listener) => listener());
}
function refresh(entry: Entry, source?: 'watch', dormant?: Load<unknown>) {
  const loader = entry.listeners.values().next().value ?? dormant;
  if (!loader) {return;}
  // A BB notification merely dirties the snapshot. Finish the in-flight
  // read and feed its cursor into a single trailing refresh. Explicit writes
  // and user reloads still supersede stale data immediately.
  if (source === 'watch' && entry.refreshing) {entry.watchPending = true; return;}
  entry.watchPending = false;
  const generation = ++entry.generation;
  entry.refreshing = true;
  if (entry.snapshot.data === undefined && !entry.snapshot.loading) {notify(entry, pending);}
  Promise.resolve().then(() => loader(source)).then(data => {
    if (generation !== entry.generation) {return;}
    entry.refreshing = false;
    entry.expires = entry.models && Array.isArray(data) && !data.length ? 0 : Date.now() + 30_000;
    if (!entry.snapshot.loading && !entry.snapshot.error && Object.is(data, entry.snapshot.data)) {return;}
    notify(entry, {data, loading: false, error: null});
  }, (error:unknown) => {
    if (generation !== entry.generation) {return;}
    entry.refreshing = false;
    entry.expires = 0;
    notify(entry, {data: entry.snapshot.data, loading: false, error: error instanceof Error ? error : new Error('Request failed')});
  }).finally(() => {
    if (generation === entry.generation && entry.watchPending) {refresh(entry, 'watch', dormant);}
  });
}
function evict(key: string, entry: Entry) {
  entry.generation++;
  cache.delete(key);
}
// Drop the old library’s personal settings, chat IDs and decision feed cursors before a new read.
window.addEventListener('paper:library-changed', () => {
  for (const [key, entry] of cache) {
    if (!key.startsWith('chats:product:') && !key.startsWith('earlier-decisions:') && !key.startsWith('chats:interactions:')
      && key !== 'settings:me' && key !== 'settings:memory' && key !== 'settings:chat-history') {continue;}
    if (!entry.listeners.size) {evict(key, entry); continue;}
    notify(entry, pending);
    refresh(entry);
  }
});
// Reuse an existing cache slot. A returning subscriber joins this read, while
// eviction, a library change or a later write still retires this generation.
/** Reconcile a lifecycle event with a retained snapshot. An opening view can
 * still be joining a background read when the final event arrives. */
export function refreshCached<T>(key: string, load: () => Promise<T>) {
  const entry = cache.get(key);
  if (entry?.listeners.size) {
    refresh(entry, 'watch');
    return false;
  }
  if (entry) {
    entry.snapshot = pending;
    entry.expires = 0;
    refresh(entry, 'watch', load);
  }
  return true;
}
// A write can return the complete public snapshot for a subscribed key.
// Older reads may still be in flight and must not overwrite that response.
export function publishData(key:string, data:unknown) {
  const entry=cache.get(key);
  if (!entry) {return;}
  entry.generation++;
  entry.refreshing=false;
  entry.watchPending=false;
  entry.expires=Date.now()+30_000;
  notify(entry,{data,loading:false,error:null});
}
export function invalidate(prefix: string, source?: 'watch', exceptKey?: string) {
  for (const [key, entry] of cache) {
    if (key===exceptKey) {continue;}
    if (source === 'watch' ? key !== prefix : !key.startsWith(prefix)) {continue;}
    if (entry.listeners.size) {refresh(entry, source);}
    else {evict(key, entry);}
  }
}

/** Cache subscriptions rather than effects so simultaneous panels share a single request.
 * A passive label can reuse a successful result until the panel opens. Explicit
 * invalidation, errors, library changes and the LRU limit still apply. */
export function useData<T>(key: string | null, load: (() => Promise<T>) | {update: (previous?: T) => Promise<T>}, passive = false): Snapshot<T> & {reload: () => void} {
  // Keep the last good value visible on an error, but restart a delta feed from scratch.
  return useIncrementalData<T>(key, (previous, _, error) =>
    typeof load === 'function' ? load() : load.update(error ? undefined : previous), passive);
}

// Only completed generations supply the cursor for a subsequent read.
// Returning the previous object confirms an unchanged response without a render.
export function useIncrementalData<T>(key: string | null, load: IncrementalLoad<T>, passive = false): Snapshot<T> & {reload: () => void} {
  const ref = useRef(load);
  const passiveRef = useRef(passive);
  // A compact label and its open picker share one subscription. Closing the
  // picker during revalidation must not evict the last verified selection.
  useLayoutEffect(() => {
    ref.current = load;
    const activated = passiveRef.current && !passive;
    passiveRef.current = passive;
    const entry = key === null ? undefined : cache.get(key);
    if (activated && entry && !entry.refreshing && entry.expires <= Date.now()) {refresh(entry);}
  }, [key, load, passive]);
  const subscribe = useCallback((listener: () => void) => {
    if (key === null) {return () => {};}
    const entry: Entry = cache.get(key) ?? {snapshot: empty, models:key.startsWith('agents:models:'), refreshing: false, generation: 0, expires: 0, listeners: new Map()};
    cache.delete(key);
    cache.set(key, entry);
    entry.listeners.set(listener, source => {
      const snapshot = current(key, ref.current);
      return ref.current(snapshot.data, source, snapshot.error);
    });
    if (!entry.refreshing && (!entry.expires || (!passiveRef.current && entry.expires <= Date.now()))) {refresh(entry);}
    if (cache.size > 64) {
      for (const [oldKey, old] of cache) {
        if (!old.listeners.size) {evict(oldKey, old);}
        if (cache.size <= 64) {break;}
      }
    }
    return () => {
      entry.listeners.delete(listener);
      if (!entry.listeners.size && (entry.refreshing || entry.snapshot.error || (!passiveRef.current && entry.expires < Date.now()))) {evict(key, entry);}
    };
  }, [key]);
  const result = useSyncExternalStore(subscribe, () => current(key, load));
  const reload = useCallback(() => {
    const entry = key === null ? undefined : cache.get(key);
    if (entry) {refresh(entry);}
  }, [key]);
  return {...result, reload};
}
