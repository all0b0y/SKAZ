import { useCallback, useEffect, useRef } from 'react';
import { addMaterial, api, invalidate, report, send, toast } from '../core';
import type { KbMaterial, KbMaterialUpdate } from '../types';

export type Named = {id: string; title: string};
export type Removal = {items: Array<Named>; done: () => void};

export function changed() {
  invalidate('materials');
  invalidate('folders');
  invalidate('wiki');
  invalidate('notifications');
}

// Track the furthest point, even when a reader jumps back before closing.
// Only one write after scrolling settles or on unmount.
export function useMaterialProgress(id?: string) {
  const state = useRef({high: 0, saved: 0, timer: 0, flush: () => {}});
  useEffect(() => {
    if (!id) {return;}
    const target = '/kb/materials/' + encodeURIComponent(id);
    const session = {high: 0, saved: 0, timer: 0, flush() {
      if (session.high <= session.saved) {return;}
      const percent = session.high;
      session.saved = percent;
      void send('PUT', '/kb/paper/materials/' + encodeURIComponent(id) + '/progress', {percent})
        .then(() => invalidate('materials:paper:')).catch(report);
    }};
    state.current = session;
    void send('POST', target + '/opened').then(() => invalidate('materials:paper:list:')).catch(report);
    return () => {
      clearTimeout(session.timer);
      session.flush();
    };
  }, [id]);
  return useCallback((percent: number) => {
    if (!id || !Number.isFinite(percent)) {return;}
    const session = state.current;
    const next = Math.min(100, Math.round(percent));
    if (next <= session.high) {return;}
    session.high = next;
    clearTimeout(session.timer);
    session.timer = window.setTimeout(session.flush, 1000);
  }, [id]);
}

export function openSource(m: KbMaterial) {
  if (m.origin?.url) {
    try {
      const url = new URL(m.origin.url);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {throw new Error();}
      window.open(url.href, '_blank', 'noopener,noreferrer');
    } catch { toast('Invalid source address.', 'error'); }
    return;
  }
  void (async () => {
    if (m.kind === 'audio' || m.kind === 'video') {
      if (await api.showMaterialFile(m.id)) {return;}
    }
    if (!await api.showInFinder?.({kind: 'material', id: m.id})) {throw new Error('The original is unavailable.');}
  })().catch(report);
}

export function retryMaterial(m: KbMaterial, reload: () => void) {
  const path = encodeURIComponent(m.id);
  if (m.status === 'failed' && !m.can_retry) {
    addMaterial(m.folder_id);
    return;
  }
  const route = m.status === 'failed' ? '/kb/imports/' + path + '/retry' : '/kb/materials/' + path + '/ingest';
  void send('POST', route).then(() => {
    changed();
    reload();
    toast('Reading ' + m.title);
  }).catch(report);
}

export function requestRemoval(items: Array<Named>, done: () => void) {
  if (items.length) {window.dispatchEvent(new CustomEvent<Removal>('paper:remove-materials', {detail: {items, done}}));}
}
export function removeMaterial(m: KbMaterial, onClose: () => void) {
  requestRemoval([{id: m.id, title: m.title}], onClose);
}

// Requests are sequential to keep memory bounded even for a full-page selection.
// Report partial failures without retrying already successful destructive actions.
export async function modify(ids: Array<string>, update?: KbMaterialUpdate) {
  let failed = 0;
  let reason = '';
  for (const id of ids) {
    try {
      const base = update ? '/kb/paper/materials/' : '/kb/materials/';
      await send(update ? 'PATCH' : 'DELETE', base + encodeURIComponent(id), update);
    } catch (error) {
      failed++;
      reason ||= error instanceof Error ? error.message : 'Couldn’t change this material.';
    }
  }
  changed();
  if (failed) {throw new Error((ids.length > 1 ? `${failed} of ${ids.length} failed. ` : '') + reason);}
}

export function copyTitles(items: Array<Named>) {
  void Promise.resolve().then(() => window.skazPaper.copyText(items.map(item => item.title).join('\n')))
    .then(() => toast('Copied')).catch(report);
}
