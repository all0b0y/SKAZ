import { MAT_KIND, WIKI_KIND } from '../reference/core';
import { fmt, WIKI_ORDER } from './r053.js';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { get, report, toast, useData } from '../core';
import type { KbMaterial, KbPageRef } from '../types';

function isElement(value: EventTarget | null): value is Element {
  return !!value && 'nodeType' in value && value.nodeType === Node.ELEMENT_NODE;
}

export function elementOf(value: EventTarget | null) {
  return isElement(value) ? value : null;
}

export const WIKI = '/kb/wiki/paper';
export const kinds = WIKI_KIND as Record<Kind, [string, string, string]>;
export type Kind = 'concept' | 'note' | 'analysis' | 'folder';
export const sections = WIKI_ORDER;
export const pagePath = (id: string) => '/kb/wiki/pages/' + encodeURIComponent(id);
export const materialPath = (id: string) => '/kb/materials/' + encodeURIComponent(id);
const dateFormatter = new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric' });
export function dateLabel(iso?: string | null) {
  if (!iso || !Number.isFinite(Date.parse(iso))) {return '—';}
  return dateFormatter.format(new Date(iso));
}
export const time = (ms: number) => fmt(ms / 1000);
function kindLabel(key:string) {
  const descriptor = MAT_KIND[key];
  if (!descriptor) {throw new Error('Missing material descriptor: ' + key);}
  return descriptor[1];
}
export const materialLabel: Record<KbMaterial['kind'], string> = {
  recording: kindLabel('audio'), video_link: kindLabel('video'), audio: kindLabel('audio'), video: kindLabel('video'),
  image: kindLabel('image'), text: 'Text', web: kindLabel('web'), pdf: kindLabel('pdf'), book: kindLabel('book'), docx: 'Document',
};
export type CatalogItem = KbPageRef & {
  kind: Kind; summary: string; links: number; sources: number; updated: string; author: 'user' | 'agent';
};
export type PageName = Pick<CatalogItem, 'id' | 'title'>;
export type Stats = {
  counts: Partial<Record<Kind, number>>; citations: number; disputed: number; pending: Array<string>;
};
export async function copy(text: string) {
  if (!text) {return toast('There is no text in this area');}
  try {
    await window.skazPaper.copyText(text);
    toast('Copied', 'ok');
  } catch (error) { report(error); }
}

const size = 50;
type Feed = { seed?: Array<CatalogItem>; rows: Array<CatalogItem>; next?: string; busy?: boolean; failure?: string };
export function useCatalog(kind?: Kind, q = '', material_id?: string) {
  const key = JSON.stringify([kind, q, material_id]);
  const load = useCallback((after?: string) =>
    get<Array<CatalogItem>>(WIKI, { kind, q: q || undefined, material_id, after, limit: size + 1 }),
    [kind, q, material_id]);
  const first = useData('wiki:catalog:' + key, () => load());
  const [next, setFeed] = useState<Feed>();
  const lead = first.data;
  const initial = useMemo<Feed>(() => ({
    seed:lead, rows:lead?.slice(0, size) ?? [], next:lead?.[size]?.id,
  }), [lead]);
  const feed = next && next.seed === lead ? next : initial;
  const { rows } = feed;
  const tail = useRef<HTMLDivElement>(null);
  const [attempt, retry] = useState(0);
  useEffect(() => {
    const target = tail.current;
    const last = rows.at(-1);
    if (!target || !last || !feed.next || !lead || feed.seed !== lead || first.loading) {return;}
    let active = true;
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry?.isIntersecting || !active) {return;}
      observer.disconnect();
      setFeed({ seed:lead, rows, next:feed.next, busy:true });
      void load(last.id).then(batch => {
        if (active) {setFeed({ seed: lead, rows: rows.concat(batch.slice(0, size)), next: batch[size]?.id });}
      }, (error: unknown) => {
        if (active) {setFeed({ seed:lead, rows, next:feed.next, busy:false, failure: error instanceof Error ? error.message : String(error) });}
      });
    }, { rootMargin: '400px' });
    observer.observe(target);
    return () => { active = false; observer.disconnect(); };
  }, [lead, feed.seed, feed.next, first.loading, attempt, rows, load]);
  async function collect(signal: AbortSignal) {
    if (first.error) {throw first.error;}
    if (first.loading) {throw new Error('Wait for the page list to load.');}
    const names = new Map<string, PageName>(rows.map(row => [row.id, row]));
    let after = rows.at(-1)?.id;
    let expected = feed.next;
    const changed = 'The page list changed. Refresh and try again.';
    while (expected) {
      signal.throwIfAborted();
      const batch = await get<Array<PageName>>(WIKI + '/selection', {kind, q:q || undefined, material_id, after});
      signal.throwIfAborted();
      if (batch[0]?.id !== expected) {throw new Error(changed);}
      expected = batch[1000]?.id;
      for (const page of batch.slice(0,1000)) {
        if (names.has(page.id)) {throw new Error(changed);}
        names.set(page.id, page);
        after = page.id;
      }
    }
    return names;
  }
  const all = {scope:lead, load:feed.next || first.error || first.loading ? collect : undefined};
  return { rows, tail, all, loading: first.loading || feed.busy, error: first.error?.message ?? feed.failure,
    retry: () => first.error ? first.reload() : retry(x => x + 1) };
}

/** Keep only a small overscan around the viewport even after scrolling thousands of pages. */
export function useWindowRows(length: number, height: number) {
  const [offset, setOffset] = useState(0);
  const first = Math.max(0, Math.min(offset, length - 90));
  const last = Math.min(length, first + 140);
  function scroll(e: React.UIEvent<HTMLElement>) {
    const row = Math.floor(e.currentTarget.scrollTop / height);
    if (row - first > 60 || row - first < 22) {setOffset(Math.max(0, row - 40));}
  }
  return { first, last, before: first * height, after: (length - last) * height, scroll };
}
