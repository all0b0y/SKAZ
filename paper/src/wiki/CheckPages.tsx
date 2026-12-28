import { useState } from 'react';
import { Aside, get, go, send, useData } from '../core';
import { Options } from '../shared/Options';
import { SortFooter, SortHeader, SortItem, SortOffer } from '../shared/Sorting';
import type { KbDeletedPage, KbPageDecision, KbReviewPage, KbReviewPages } from '../types';
import { deleted, pagesChanged } from './Deleted';
import { MergePage } from './MergePage';

const path = '/kb/wiki/check';
const choices = [['keep','Keep'],['delete','Delete'],['later','Later']] as const;
type Choice = typeof choices[number][0];

export function CheckPages() {
  const {data,error,reload} = useData('wiki:check',()=>get<KbReviewPages>(path));
  const [open, show] = useState(false);
  if (error) {return <p className="t-meta" role="alert">{error.message} <button type="button" className="lnk" onClick={reload}>Retry</button></p>;}
  const pages = data?.pages;
  if (!pages?.length) {return null;}
  const title = pages.length === 1 ? '1 page to check' : pages.length + ' pages to check';
  const hint = pages.length === 1
    ? 'The last update did not name it again, and it has one short statement. You decide.'
    : 'The last update did not name them again, and each has one short statement. You decide.';
  return <>
    <SortOffer label="Pages to check" title={title} hint={hint} action="Check pages" sort={()=>show(true)}/>
    {open && <CheckSheet pages={pages} title={title} close={()=>show(false)}/>}
  </>;
}

function CheckSheet({pages,title,close}:{pages:Array<KbReviewPage>; title:string; close:()=>void}) {
  const [picked, set] = useState<ReadonlyMap<string,Choice>>(new Map());
  const [merge, setMerge] = useState<KbReviewPage>();
  const [busy, wait] = useState(false);
  const choice = (p:KbReviewPage) => picked.get(p.revision) ?? 'later';
  const keep = pages.filter(p=>choice(p)==='keep');
  const remove = pages.filter(p=>choice(p)==='delete');
  const what = [keep.length && 'keep ' + keep.length, remove.length && 'delete ' + remove.length].filter(Boolean).join(', ');
  const dismiss = () => {if (!busy) {close();}};
  async function apply() {
    if (busy || !what) {return;}
    wait(true);
    const copies: Array<KbDeletedPage> = [];
    try {
      for (const page of [...keep,...remove]) {
        const result = await send<KbPageDecision>('POST',path+'/'+encodeURIComponent(page.id),{
          choice:choice(page), revision:page.revision,
        });
        if (result.undo_id) {copies.push({title:page.title,undo_id:result.undo_id});}
      }
      deleted(copies);
      close();
    } catch (error) {deleted(copies,{error,total:remove.length});}
    finally {pagesChanged(); wait(false);}
  }
  return <Aside onClose={dismiss}>
    <SortHeader title="Check pages" close={dismiss}/>
    <div className="tp-scroll" tabIndex={-1}>
      <h2>{title}</h2>
      <ul className="x-sort">{pages.map(page=><SortItem key={page.id} title={page.title} by={page.material}
        reason={page.statement} open={()=>{if (!busy) {close(); go('wiki',{p:page.id});}}}
        choice={choice(page)==='delete' ? 'remove' : choice(page)}>
        <div className="wk-topic-actions"><Options label={'What to do with «'+page.title+'»'} items={choices} value={choice(page)} disabled={busy}
          choose={next=>set(new Map(picked).set(page.revision,next))}/>
          <button type="button" className="btn ghost sm" disabled={busy} onClick={()=>setMerge(page)}>Merge…</button>
        </div>
      </SortItem>)}</ul>
    </div>
    <SortFooter hint="Kept pages won’t be offered again. You can bring deleted pages back for 30 days."
      busy={busy} what={what} sort={apply}/>
    {merge && <MergePage page={merge} close={()=>setMerge(undefined)} done={()=>{if (pages.length===1) {close();}}}/>}
  </Aside>;
}
