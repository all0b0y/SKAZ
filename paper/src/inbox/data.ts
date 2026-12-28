import { useEffect, useRef, useState } from 'react';
import { api, get, go, invalidate, report, send, toast, useData } from '../core';
import type { KbNotification as Notice, KbNotificationFeed } from '../types';

export type Section = 'decisions' | 'updates';
type Page = KbNotificationFeed & {updates:number; unread_updates:number; next_id:string | null};
export const path = '/kb/paper/notifications';
export const originalPath = (n: Notice) => '/kb/notifications/' + encodeURIComponent(n.id);
const load = (section:Section, focus_id?:string, after_id?:string) =>
  get<Page>(path, {section, limit:36, focus_id, after_id});

type More = {first:Page; items: Array<Notice>; next:string | null};
export function useSection(section:Section, enabled:boolean, focus?:string) {
  const page = useData(enabled ? 'notifications:page:' + section + ':' + (focus ?? '') : null, () => load(section, focus));
  const [more, append] = useState<More>();
  const [error, fail] = useState<Error>();
  const marker = useRef<HTMLDivElement>(null);
  const current = page.data === more?.first ? more : undefined;
  const items = current?.items ?? page.data?.items ?? [];
  const cursor = current ? current.next : page.data?.next_id;
  useEffect(() => {
    const data = page.data;
    const el = marker.current;
    if (!data || !el || !cursor || page.loading || error) {return;}
    let live = true;
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(e => e.isIntersecting)) {return;}
      observer.disconnect();
      void load(section, focus, cursor).then(next => {
        if (live) {append({first:data, items:[...(current?.items ?? data.items), ...next.items], next:next.next_id});}
      }, (error_:unknown) => {
        if (live) {fail(error_ instanceof Error ? error_ : new Error('Could not load notifications.'));}
      });
    }, {rootMargin:'180px'});
    observer.observe(el);
    return () => { live = false; observer.disconnect(); };
  }, [page.data, page.loading, cursor, error, current, section, focus]);
  return {data:page.data, marker, items, error:page.error ?? error, retry:() => { fail(undefined); page.reload(); }};
}

export function refresh() {
  invalidate('notifications:page:');
  invalidate('notifications:feed');
}

export async function mark(n: Notice) {
  if (n.read_at === null) {
    await send('POST', originalPath(n) + '/read');
    refresh();
  }
}

export const field = (n:Notice, key:string) => {
  const value = n.payload[key];
  return typeof value === 'string' ? value : '';
};
export const material = (n:Notice) => n.subject?.type === 'material' ? n.subject.id : field(n, 'material_id');
export const pageId = (n:Notice) => n.subject?.type === 'page' ? n.subject.id : field(n, 'page_id');
export const hasTarget = (n:Notice) => !!(n.kind === 'explore_watch' || n.subject || material(n) || pageId(n) ||
  (n.kind === 'export_done' && field(n,'path') && api.showInFinder));

export async function open(n:Notice) {
  const subject = n.subject;
  if (n.kind === 'export_done' && field(n,'path')) {
    if (!await api.showInFinder?.({kind:'export', path:field(n,'path')})) {throw new Error('The export is no longer available.');}
  } else if (n.kind === 'explore_watch') {
    // The report stands in the window of the agent.
    go('explore', {});
  } else if (pageId(n)) {
    go('wiki', {p:pageId(n), seg:field(n,'explanation_block_id') || subject?.block_id || undefined});
  } else if (material(n)) {
    go('materials', {m:material(n), seg:subject?.seg ?? undefined});
  } else if (subject?.type === 'chat') {go('chats', {c:subject.id});}
  await mark(n);
}

export async function keep(n:Notice) {
  const link = n.kind === 'link_failed';
  const local = path + '/' + encodeURIComponent(n.id);
  const saved = link ? await send<{seq:number}>('POST', local + '/keep', {seq:n.seq}) :
    await send<Notice>('POST', originalPath(n) + '/resolve', {action:'keep_both'});
  if (!link && !n.read_at) {await send('POST', originalPath(n) + '/read').catch(report);}
  refresh();
  toast('Kept as it is', 'ok', {label:'Undo', onClick:() => {
    void send('POST', local + '/undo', {seq:saved.seq, unread:!n.read_at}).then(refresh,report);
  }});
}
