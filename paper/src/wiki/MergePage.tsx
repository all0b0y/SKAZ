import { useState } from 'react';
import { get, send, toast } from '../core';
import { useDelayed, usePages } from '../materials/catalog';
import type { KbMergedPage, KbPageMerge } from '../types';
import { ChoiceDialog, SearchChoices } from './ChoiceDialog';
import { pagePath, WIKI } from './data';
import type { PageName } from './data';
import { pagesChanged } from './Deleted';

export function MergePage({page,close,done}:{page:PageName; close:()=>void; done:(target:string)=>void}) {
  const [text, set] = useState('');
  const [id, choose] = useState('');
  const q = useDelayed(text.trim());
  const {items,loading,failed,footer} = usePages<PageName>('wiki:merge:'+q,async after=>{
    const rows = await get<Array<PageName>>(WIKI,{kind:'concept',q,after:after?.id,limit:41});
    return {items:rows.slice(0,40),more:rows.length>40};
  },'Loading pages…');
  const choices = items.filter(row=>row.id!==page.id);
  const target = choices.find(row=>row.id===id);
  async function save() {
    if (!target) {return;}
    const body: KbPageMerge = {into_id:target.id};
    const result = await send<KbMergedPage>('POST',pagePath(page.id)+'/merge',body);
    toast('«'+page.title+'» merged into «'+target.title+'»','ok',{label:'Undo',onClick:async()=>{
      await send('POST','/kb/wiki/merges/'+encodeURIComponent(result.undo_id)+'/undo');
      pagesChanged();
    }});
    return target.id;
  }
  return <ChoiceDialog title="Merge page" submit="Merge" close={close} enabled={!!target && q===text.trim()}
    save={save} fallback="Could not merge these pages." done={into=>{if (into) {pagesChanged(); done(into);}}}>
    <p>Move everything from «{page.title}» into another page. Its name will lead there.</p>
    <SearchChoices name="page" label="Choose a page" placeholder="Search pages" empty="No other pages found."
      text={text} set={set} id={id} choose={choose} items={choices} loading={loading} failed={failed} footer={footer}/>
  </ChoiceDialog>;
}
