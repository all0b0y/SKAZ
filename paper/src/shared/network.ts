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
}): Promise<{chats: Array<KbChatSummary>; boundChatIds: Array<string>; total: number}> {
  const req = {op: 'list' as const, ...options};
  if(!api.bbChat){throw new Error('Chat service unavailable.');}
  const reply = await api.bbChat(req);
  if (reply.kind === 'error') {throw new Error(reply.message);}
  if (reply.kind !== 'list') {throw new Error('Expected a list of chats.');}
  const total = 'total' in reply && typeof reply.total === 'number' ? reply.total : reply.chats.length;
  return { chats: reply.chats, boundChatIds: reply.boundChatIds, total };
}

type Snapshot<T> = { data: T | undefined; error: Error | null; loading: boolean };
type Load<T> = (source?: 'watch') => Promise<T>;
type IncrementalLoad<T> = (previous: T | undefined, source?: 'watch') => Promise<T>;
type Entry = {
  snapshot: Snapshot<unknown>;
  listeners: Map<() => void, Load<unknown>>;
  generation: number;
  refreshing: boolean;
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
function refresh(entry: Entry, source?: 'watch') {
  const loader = entry.listeners.values().next().value;
  if (!loader) {return;}
  const generation = ++entry.generation;
  entry.refreshing = true;
  if (entry.snapshot.data === undefined && !entry.snapshot.loading) {notify(entry, pending);}
  Promise.resolve().then(() => loader(source)).then(data => {
    if (generation !== entry.generation) {return;}
    entry.refreshing = false;
    entry.expires = Date.now() + 30_000;
    if (!entry.snapshot.loading && !entry.snapshot.error && Object.is(data, entry.snapshot.data)) {return;}
    notify(entry, {data, loading: false, error: null});
  }, (error:unknown) => {
    if (generation !== entry.generation) {return;}
    entry.refreshing = false;
    entry.expires = 0;
    notify(entry, {data: entry.snapshot.data, loading: false, error: error instanceof Error ? error : new Error('Request failed')});
  });
}
function evict(key: string, entry: Entry) {
  entry.generation++;
  cache.delete(key);
}
// A write can return the complete public snapshot for a subscribed key.
// Older reads may still be in flight and must not overwrite that response.
export function publishData(key:string, data:unknown) {
  const entry=cache.get(key);
  if (!entry) {return;}
  entry.generation++;
  entry.refreshing=false;
  entry.expires=Date.now()+30_000;
  notify(entry,{data,loading:false,error:null});
}
export function invalidate(prefix: string, source?: 'watch') {
  for (const [key, entry] of cache) {
    if (source === 'watch' ? key !== prefix : !key.startsWith(prefix)) {continue;}
    if (entry.listeners.size) {refresh(entry, source);}
    else {evict(key, entry);}
  }
}

/** Cache subscriptions rather than effects so simultaneous panels share a single request.
 * A passive label can reuse a successful result until the panel opens. Explicit
 * invalidation, errors, library changes and the LRU limit still apply. */
export function useData<T>(key: string | null, load: () => Promise<T>, passive = false): Snapshot<T> & {reload: () => void} {
  return useIncrementalData(key, () => load(), passive);
}

// Only completed generations supply the cursor for a subsequent read.
// Returning the previous object confirms an unchanged response without a render.
export function useIncrementalData<T>(key: string | null, load: IncrementalLoad<T>, passive = false): Snapshot<T> & {reload: () => void} {
  const ref = useRef(load);
  useLayoutEffect(()=>{ref.current=load;},[load]);
  const subscribe = useCallback((listener: () => void) => {
    if (key === null) {return () => {};}
    const entry: Entry = cache.get(key) ?? {snapshot: empty, refreshing: false, generation: 0, expires: 0, listeners: new Map()};
    cache.delete(key);
    cache.set(key, entry);
    entry.listeners.set(listener, source => ref.current(current(key, ref.current).data, source));
    if (!entry.refreshing && (!entry.expires || (!passive && entry.expires <= Date.now()))) {refresh(entry);}
    if (cache.size > 64) {
      for (const [oldKey, old] of cache) {
        if (!old.listeners.size) {evict(oldKey, old);}
        if (cache.size <= 64) {break;}
      }
    }
    return () => {
      entry.listeners.delete(listener);
      if (!entry.listeners.size && (entry.refreshing || entry.snapshot.error || (!passive && entry.expires < Date.now()))) {evict(key, entry);}
    };
  }, [key,passive]);
  const result = useSyncExternalStore(subscribe, () => current(key, load));
  const reload = useCallback(() => {
    const entry = key === null ? undefined : cache.get(key);
    if (entry) {refresh(entry);}
  }, [key]);
  return {...result, reload};
}
