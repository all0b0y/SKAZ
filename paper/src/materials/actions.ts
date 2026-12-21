import { useCallback, useEffect, useState } from 'react';
import { addMaterial, api, get, invalidate, report, send, toast, useData } from '../core';
import type { KbMaterial } from '../types';

export type Named = {id: string; title: string; folder_id?: string};
export type Removal = {items: Array<Named>; done: () => void};

export function changed(settledPreview?:string) {
  // A confirmed deletion will immediately subscribe to just the skipped IDs.
  // Do not start a second forecast for the previous selection on the same tick.
  invalidate('materials',undefined,settledPreview);
  invalidate('folders');
  invalidate('wiki');
  invalidate('notifications');
}

type Reading = {high:number; latest:number; saved?:number; inflight:boolean; tries:number; timer:number};
const pending = new Map<string, Reading>();
window.addEventListener('paper:library-changed',()=>{
  for (const row of pending.values()) {clearTimeout(row.timer);}
  pending.clear();
});

// One serial writer per active document. An old retry cannot overwrite a newer position.
function savePosition(id:string, row:Reading) {
  if (row.inflight || pending.get(id)!==row) {return;}
  clearTimeout(row.timer);
  const position=row.latest;
  const percent=row.high;
  row.inflight=true;
  void send<{percent:number; position:number}>('PUT', '/kb/paper/materials/'+encodeURIComponent(id)+'/progress',
    {percent, position}).then(() => {
    row.saved=position;
    row.tries=0;
    invalidate('materials:paper:info:'+id);
  }).catch((error:unknown)=>{
    if (++row.tries===1) {report(error);}
  }).finally(()=>{
    row.inflight=false;
    if (pending.get(id)!==row) {return;}
    if (row.saved===row.latest && row.high===percent || row.tries>=3) {
      pending.delete(id);
      return;
    }
    row.timer=window.setTimeout(()=>savePosition(id,row),row.tries ? 1000*row.tries : 0);
  });
}

export function useMaterialPosition(id?:string):number|null|undefined {
  const {data,error}=useData(id ? 'materials:paper:info:'+id : null, () =>
    get<{items:Array<{position?:number|null}>}>('/kb/paper/materials',{id,limit:1}));
  // A later background write must not scroll a reader that is already open.
  const [initial,setInitial]=useState<{id?:string;value?:number|null}>({});
  if (initial.id!==id || initial.value===undefined && (data || error)) {
    const value=id ? pending.get(id)?.latest ?? (data || error ? data?.items[0]?.position ?? null : undefined) : null;
    setInitial({id,value});
    return value;
  }
  return initial.value;
}

export function useMaterialProgress(id?: string) {
  useEffect(()=>{
    if (!id) {return;}
    void send('POST','/kb/materials/'+encodeURIComponent(id)+'/opened').catch(report);
    return ()=>{
      const row=pending.get(id);
      if (row) {savePosition(id,row);}
    };
  },[id]);
  return useCallback((percent:number)=>{
    if (!id || !Number.isFinite(percent)) {return;}
    const position=Math.max(0,Math.min(100,Math.round(percent)));
    const row=pending.get(id) ?? {high:0,latest:position,tries:0,inflight:false,timer:0};
    row.latest=position;
    row.high=Math.max(row.high,position);
    pending.set(id,row);
    clearTimeout(row.timer);
    row.timer=window.setTimeout(()=>savePosition(id,row),1000);
  },[id]);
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

export type Outcome = {item: Named; error?: string; warnings?: Array<string>};
export type Change = {title:string} | {folder_id:string};
export async function modify(items: Array<Named>, change: Change) {
  const outcomes: Array<Outcome>=[];
  for (const item of items) {
    try {
      const result=await send<{warnings?:Array<string>}>('PATCH','/kb/paper/materials/'+encodeURIComponent(item.id),
        {...change,expected_title:item.title,expected_folder_id:item.folder_id});
      outcomes.push({item, warnings: result?.warnings});
    } catch (error) {
      outcomes.push({item,error:error instanceof Error && error.message || 'Couldn’t change this material.'});
    }
  }
  changed();
  return outcomes;
}

export async function modifyOne(item:Named, change:Change) {
  const [result]=await modify([item],change);
  if (result?.error) {throw new Error('«'+item.title+'» · '+result.error);}
  if (result?.warnings?.length) {report(result.warnings.join(' · '));}
}

export function copyTitles(items: Array<Named>) {
  void Promise.resolve().then(() => window.skazPaper.copyText(items.map(item => item.title).join('\n')))
    .then(() => toast('Copied')).catch(report);
}
