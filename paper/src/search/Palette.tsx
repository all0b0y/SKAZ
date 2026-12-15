import { useLayoutEffect, useRef } from 'react';
import { Dialog, get, go, mark, report, toast } from '../core';
import type { KbStudyOverview } from '../types';
import { open, template } from '../reference/search';

function Results({onClose}:{onClose:()=>void}) {
  const box=useRef<HTMLDivElement>(null);
  useLayoutEffect(()=>{
    const node=box.current;
    if(!node){return;}
    // Fixed template from search.js. It escapes every dynamic title and preview.
    node.innerHTML=template;
    return open(node,{
      go, close:onClose,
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
  },[onClose]);
  return <div ref={box} style={{display:'contents'}}/>;
}

export default function Palette({onClose}:{onClose:()=>void}) {
  return <Dialog title="Search or ask" className="dlg-palette" onClose={onClose} custom>
    <Results onClose={onClose}/>
  </Dialog>;
}
