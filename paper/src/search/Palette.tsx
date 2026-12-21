import { useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Dialog, get, go, mark, report, toast } from '../core';
import { AnimalLoader } from '../shared/AnimalLoader';
import type { KbStudyOverview } from '../types';
import { open, template } from '../reference/search';

type PaletteProps={onClose:()=>void; initialQuery?:string};
function Results({onClose,initialQuery}:PaletteProps) {
  const box=useRef<HTMLDivElement>(null);
  const [indicator,showIndicator]=useState<Element|null>(null);
  useLayoutEffect(()=>{
    const node=box.current;
    if(!node){return;}
    // Fixed template from search.js. It escapes every dynamic title and preview.
    node.innerHTML=template;
    const top=node.querySelector('.ps-top');
    return open(node,{
      go, close:onClose, initialQuery,
      pending:visible=>showIndicator(visible?top:null),
      measure:ms=>mark('P31',ms),
      record:()=>window.dispatchEvent(new Event('paper:record')),
      error:report,
      overview:()=>get<KbStudyOverview>('/kb/study/overview'),
      load:async q=>{
        const result=await get<{degraded:boolean;elapsed:number}>('/kb/paper/search',{q});
        if(result.degraded) {toast('Some library results could not be searched.','error');}
        return result;
      },
    });
  },[onClose,initialQuery]);
  return <>
    <div ref={box} style={{display:'contents'}}/>
    {indicator && createPortal(<span role="status" aria-label="Searching the library"><AnimalLoader size="inline"/></span>,indicator)}
  </>;
}

export default function Palette({onClose,initialQuery}:PaletteProps) {
  return <Dialog title="Search or ask" className="dlg-palette" onClose={onClose} custom>
    <Results onClose={onClose} initialQuery={initialQuery}/>
  </Dialog>;
}
