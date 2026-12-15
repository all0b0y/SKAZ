import { isPageHidden } from '../shared/visibility';
import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api, get, go, invalidate, report, send, toast, useData, useLook } from '../core';
import type { KbFolder, KbSpeechDefaults, KbSpeechMaterial } from '../types';
import { recording, draw } from '../reference/rec';
import { recordingLevel } from '../settings/device';
import type { Stream } from './capture';
import {isElement,slot} from '../shared/dom';

const Options=lazy(()=>import('./Options'));
type Phase='idle'|'on'|'paused';

// Keep the anchor alive when changing folders in the open idle menu, as syncFolder does in rec.js.
function paintRecorder(phase:Phase,seconds:number,target:KbFolder|undefined,failed:boolean) {
  const host=slot('#kb-rec');
  const name=target?.name??(failed?'Unavailable':'Inbox');
  const current=host.querySelector<HTMLButtonElement>('.rec-opt');
  if(current && phase==='idle') {
    slot('.t',current).textContent=name;
    current.setAttribute('aria-label','Save to '+name+'. Change folder');
    return;
  }
  host.dataset.state=phase;
  const fallback={id:'',name,created_at:'',material_count:0,system:true};
  host.innerHTML=recording(phase,seconds,[target??fallback],{
    folder:target?.id??'',mic:'',system:false,lang:'',
  }).html();
}

async function defaultFolder() {
  const {folder_id}=await get<KbSpeechDefaults>('/kb/recordings/defaults');
  return (await get<Array<KbFolder>>('/kb/folders',{id:folder_id}))[0];
}

export function Recorder({ready}:{ready:boolean}) {
  const host=slot('#kb-rec');
  const look=useLook();
  const [picked,select]=useState<KbFolder>();
  const {data:initial,error}=useData(ready?'folders:recording':null,defaultFolder);
  const target=picked ?? initial;
  const [phase,setPhase]=useState<Phase>('idle');
  const [anchor,setAnchor]=useState<HTMLElement|null>(null);
  const [busy,setBusy]=useState(false);
  const stream=useRef<Stream>();
  const material=useRef<KbSpeechMaterial>();
  const clock=useRef(0);
  const task=useRef<Promise<boolean>>();
  const failed=useRef(false);
  const operate=useRef<(action:string)=>Promise<boolean>>(async()=>false);

  async function perform(action:string) {
    setAnchor(null);
    const previous=material.current;
    try {
      if(action==='rec-stop'||(action==='rec-pause'&&stream.current)) {
        const pause=action==='rec-pause';
        if(!previous){return;}
        if(stream.current){
          clock.current=stream.current.elapsed();
          const capture=stream.current;
          stream.current=undefined;
          try { await capture.finish(pause?'pause':'stop'); }
          catch(error_) {
            failed.current=true;
            material.current=undefined;
            setPhase('idle');
            throw error_;
          }
        } else {
          await send('POST','/kb/recordings/'+previous.material_id+'/stop');
          api.reportCaptureState?.({recorderState:'stopped',pending:0,failed:0});
        }
        setPhase(pause?'paused':'idle');
        if(!pause){
          material.current=undefined;
          clock.current=0;
          toast('Saved to «'+target?.name+'»','ok',{label:'Open',onClick:()=>go('materials',{m:previous.material_id})});
        }
      } else if(!stream.current && ready && target){
        const {begin}=await import('./capture');
        const capture=await begin(target.id,previous,message=>{
          toast(message,'error');
          void operate.current('rec-stop');
        });
        stream.current=capture;
        material.current=capture.material;
        failed.current=false;
        setPhase('on');
        toast('Recording into «'+target.name+'»');
      }
    } finally {
      invalidate('materials');
      invalidate('folders');
    }
  }
  useLayoutEffect(()=>{operate.current=action=>{
    if(task.current) {return task.current;}
    setBusy(true);
    task.current=perform(action).then(()=>true,(error_:unknown)=>{
      report(error_);
      return false;
    }).finally(()=>{task.current=undefined; setBusy(false);});
    return task.current;
  };});

  useEffect(()=>{
    const record=()=>{ if(!material.current){void operate.current('rec-start');} };
    const options=()=>setAnchor(host.querySelector('[data-act=rec-opts]'));
    const click=(event:MouseEvent)=>{
      const button=isElement(event.target)?event.target.closest('button'):null;
      if(!button||button.disabled){return;}
      const action=button.dataset.act;
      if(action==='rec-opts'){setAnchor(current=>current?null:button);}
      else if(action){void operate.current(action);}
    };
    window.addEventListener('paper:record',record);
    window.addEventListener('paper:record-options',options);
    host.addEventListener('click',click);
    const off=api.onPrepareQuit?.(async()=>{
      if(task.current && !await task.current){return false;}
      if(material.current){return operate.current('rec-stop');}
      return !failed.current;
    });
    return ()=>{
      off?.();
      host.removeEventListener('click',click);
      window.removeEventListener('paper:record',record);
      window.removeEventListener('paper:record-options',options);
    };
  },[host]);
  useLayoutEffect(()=>{
    paintRecorder(phase,clock.current,target,!!error);
  },[phase,target,error]);
  useLayoutEffect(()=>{
    host.querySelectorAll('button').forEach(button=>{
      button.disabled=busy||(!material.current && (!ready||!target));
    });
  },[host,phase,target,ready,busy,error]);
  useEffect(()=>{
    if(phase!=='on'){return;}
    const bins=new Float32Array(13),levels:Array<number>=[];
    let timer=0;
    function tick(){
      const current=stream.current;
      if(!current||isPageHidden()){return;}
      const seconds=current.elapsed();
      if(seconds!==clock.current) {
        clock.current=seconds;
        // A refresh of folder metadata can replace rec.js's markup even when
        // the folder id is unchanged. Update the current clock once per second.
        const time=host.querySelector('.rec-clock');
        if(time) {time.textContent=String(Math.floor(seconds/60)).padStart(2,'0')+':'+String(seconds%60).padStart(2,'0');}
      }
      current.analyse(bins);
      draw(host,levels,bins);
      recordingLevel(bins);
    }
    const change=()=>{
      clearInterval(timer);
      if(!isPageHidden()){ tick(); timer=window.setInterval(tick,look.motion==='calm'?400:100); }
    };
    change();
    document.addEventListener('paper-visibility',change);
    return ()=>{clearInterval(timer);recordingLevel();document.removeEventListener('paper-visibility',change);};
  },[phase,host,look.motion,target?.id]);
  async function choose(folder:KbFolder){
    const current=material.current;
    if(current){setAnchor(null);}
    if(current && current.folder_id!==folder.id) {
      await send('PATCH','/kb/paper/materials/'+current.material_id,{folder_id:folder.id});
      material.current={...current,folder_id:folder.id};
      invalidate('materials');
      invalidate('folders');
      toast('This recording now goes to «'+folder.name+'»');
    }
    select(folder);
  }
  return anchor&&target?<Suspense fallback={null}><Options phase={phase} current={target} anchor={anchor}
    start={()=>void operate.current('rec-start')} choose={choose} close={()=>setAnchor(null)}/></Suspense>:null;
}
