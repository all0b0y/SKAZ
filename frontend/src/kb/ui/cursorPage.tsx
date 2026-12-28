import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { errorText } from '../api/client';
import { Button } from './Button';

export const PAGE_SIZE = 50;
export type PageCursor = { after_key: string; after_id: string; after_rank?: number };
interface Window<T> { rows: Array<T>; next: PageCursor | null }
interface Controls { number: number; hasNext: boolean; loading: boolean; previous: () => void; next: () => void }

/** Keep two data pages; older breadcrumbs are just sort keys. A filter/library change starts from page one. */
export function useCursorPage<T>(scope: string, revision: unknown, enabled: boolean,
  fetch: (cursor: PageCursor | undefined, limit: number) => Promise<Array<T>>, cursorOf: (last: T) => PageCursor) {
  const [nav, setNav] = useState<{ scope: string; trail: Array<PageCursor> }>({ scope, trail: [] });
  if (nav.scope !== scope) { setNav({ scope, trail: [] }); }
  const trail = nav.scope === scope ? nav.trail : [];
  const cursor = trail.at(-1);
  const key = JSON.stringify([scope, cursor]);
  const [attempt, retry] = useState(0);
  const [result, publish] = useState<{ key: string; value?: Window<T>; error?: string; loading: boolean }>({ key: '', loading: true });
  const cache = useRef({ scope, revision, attempt, pages: new Map<string, Window<T>>() });
  const source = useRef({ fetch, cursorOf });
  useLayoutEffect(() => { source.current = { fetch, cursorOf }; }, [fetch, cursorOf]);
  useEffect(() => {
    if (!enabled) { return undefined; }
    if (cache.current.scope !== scope || cache.current.revision !== revision || cache.current.attempt !== attempt) {
      cache.current = { scope, revision, attempt, pages: new Map() };
    }
    const pages = cache.current.pages;
    const hit = pages.get(key);
    if (hit) { publish({ key, value: hit, loading: false }); return undefined; }
    let active = true;
    publish((prev) => ({ key, value: prev.key === key ? prev.value : undefined, loading: true }));
    const { fetch: request, cursorOf: toCursor } = source.current;
    request(cursor, PAGE_SIZE + 1).then((batch) => {
      if (!active) { return; }
      if (cursor && !batch.length) {
        setNav((current) => ({ scope, trail: current.trail.slice(0, -1) }));
        return;
      }
      const rows = batch.slice(0, PAGE_SIZE);
      const last = rows.at(-1);
      const value = { rows, next: batch.length > PAGE_SIZE && last !== undefined ? toCursor(last) : null };
      pages.set(key, value);
      const oldest = pages.keys().next();
      if (pages.size > 2 && !oldest.done) { pages.delete(oldest.value); }
      publish({ key, value, loading: false });
    }, (error: unknown) => { if (active) { publish((prev) => ({ key, value: prev.key === key ? prev.value : undefined, error: errorText(error), loading: false })); } });
    return () => { active = false; };
  }, [key, scope, cursor, revision, enabled, attempt]);
  const current = result.key === key ? result : undefined;
  const nextCursor = current?.value?.next;
  return { rows: current?.value?.rows ?? [], loaded: current?.value !== undefined, error: current?.error,
    loading: enabled && (!current || current.loading), number: trail.length + 1, hasNext: !!nextCursor,
    reload: () => retry((n) => n + 1), previous: () => setNav({ scope, trail: trail.slice(0, -1) }),
    next: () => { if (nextCursor && !current?.loading) { setNav({ scope, trail: [...trail, nextCursor] }); } } };
}

export function PageControls({ label, page }: { label: string; page: Controls }) {
  if (page.number === 1 && !page.hasNext) { return null; }
  return <nav className="kb-page-nav" aria-label={`${label} pages`} data-sel-keep="">
    <Button size="sm" disabled={page.number === 1} onClick={page.previous}>Previous page</Button>
    <span aria-live="polite">Page {page.number}</span>
    <Button size="sm" disabled={!page.hasNext || page.loading} onClick={page.next}>Next page</Button>
  </nav>;
}
