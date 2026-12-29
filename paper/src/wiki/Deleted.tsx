import { get, invalidate, report, send, toast, useData } from '../core';
import { SetAside, Trace } from '../shared/SetAside';
import type { KbDeletedPage, KbDeletedPages, KbPageRecovery } from '../types';

const base = '/kb/wiki/recently-deleted';

export function pagesChanged() {
  for (const key of ['wiki','materials','chats','study','graph']) {invalidate(key);}
  window.dispatchEvent(new Event('paper:wiki-changed'));
}

async function restore(pages: ReadonlyArray<KbDeletedPage>) {
  const warnings: Array<string> = [];
  // Each unlink saw the preceding deletion. Reverse them to recover shared links.
  for (const page of [...pages].reverse()) {
    try {
      const result = await send<KbPageRecovery>('POST', base + '/' + encodeURIComponent(page.undo_id) + '/restore');
      warnings.push(...result.warnings);
    } catch (error) {
      warnings.push(error instanceof Error ? error.message : 'Could not bring back «' + page.title + '».');
    }
  }
  pagesChanged();
  if (warnings.length) {report(warnings.join(' '));}
}

export function deleted(pages: ReadonlyArray<KbDeletedPage>, failure?: {error:unknown; total:number}) {
  const first = pages[0];
  if (!first) {
    if (failure) {report(failure.error);}
    return;
  }
  const action = {label:'Undo', onClick:()=>restore(pages)};
  if (failure) {
    const reason = failure.error instanceof Error ? failure.error.message : 'Deletion stopped.';
    toast('Deleted ' + pages.length + ' of ' + failure.total + ' pages. ' + reason, 'error', action);
    return;
  }
  const title = pages.length === 1 ? '«' + first.title + '»' : pages.length + ' pages';
  toast(title + ' deleted', 'ok', action);
}

export function RecentlyDeleted() {
  const {data,error,reload} = useData('wiki:deleted',()=>get<KbDeletedPages>(base));
  if (error) {return <p role="alert" className="t-meta">{error.message} <button type="button" className="lnk" onClick={reload}>Retry</button></p>;}
  const pages = data?.pages ?? [];
  return <SetAside label="Recently deleted" count={pages.length} hint="You can bring a page back for 30 days after deleting it.">
    {pages.map(page=><Trace key={page.undo_id} restore={()=>restore([page])}><b>{page.title}</b></Trace>)}
  </SetAside>;
}
