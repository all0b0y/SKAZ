import { isPageHidden } from '../shared/visibility';
import { AnimalLoader } from '../shared/AnimalLoader';
import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { api, get, go, invalidate, Popover, report, send, toast, useData, useLook, useRoute } from '../core';
import type { KbFolder, KbSpeechDefaults, KbSpeechMaterial } from '../types';
import { rec, clock as formatClock } from '../reference/rec';
import { recordingLevel } from '../settings/device';
import type { Stream } from './capture';
import {isElement,slot} from '../shared/dom';
import {useOpenLibrary} from '../shared/library';
import {reportRecording} from './now';

const Options=lazy(()=>import('./Options'));
type Phase='idle'|'on'|'paused';

async function defaultFolder() {
  const {folder_id}=await get<KbSpeechDefaults>('/kb/recordings/defaults');
  const [folder]=await get<Array<KbFolder>>('/kb/folders',{id:folder_id});
  if(!folder){throw new Error('Recording folder unavailable.');}
  return folder;
}

export function Recorder({ready}:{ready:boolean}) {
  const host=slot('#kb-rec');
  const look=useLook();
  const metering=useRoute().s==='settings';
  const library=useOpenLibrary();
  const [picked,select]=useState<{folder:KbFolder;library:string|null}>();
  // Palette and intake shortcuts can arrive while the initial request is in flight.
  const pending=useRef<Promise<KbFolder>>();
  function folderRequest(){
    pending.current??=defaultFolder().finally(()=>{pending.current=undefined;});
    return pending.current;
  }
  const {data:initial,error,reload}=useData(ready?'folders:recording':null,folderRequest);
  // A folder of another library is not a place to record into. While none is open, the choice stays.
  const target=picked && (!library || picked.library===library) ? picked.folder : initial;
  const unavailable=!target && error;
  const [phase,setPhase]=useState<Phase>('idle');
  const [anchor,setAnchor]=useState<HTMLElement|null>(null);
  const [operation,setOperation]=useState('');
  const busy=!!operation;
  const [activity]=useState(()=>document.createElement('span'));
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
      } else if(!stream.current && ready){
        const folder=target??await folderRequest();
        const {begin}=await import('./capture');
        const capture=await begin(folder.id,previous,message=>{
          toast(message,'error');
          void operate.current('rec-stop');
        });
        stream.current=capture;
        material.current=capture.material;
        failed.current=false;
        setPhase('on');
        toast('Recording into «'+folder.name+'»');
      }
    } finally {
      invalidate('materials');
      invalidate('folders');
    }
  }
  useEffect(()=>{
    reportRecording(phase==='idle'&&!busy ? undefined : {title:material.current?.title??'',paused:phase==='paused'});
    return ()=>reportRecording(undefined);
  },[phase,busy]);
  useLayoutEffect(()=>{operate.current=action=>{
    if(task.current) {return task.current;}
    setOperation(action==='rec-stop'?'Saving recording':action==='rec-start'?'Starting recording':
      stream.current?'Pausing recording':'Resuming recording');
    task.current=perform(action).then(()=>true,(error_:unknown)=>{
      report(error_);
      return false;
    }).finally(()=>{task.current=undefined; setOperation('');});
    return task.current;
  };});

  useEffect(()=>{
    const record=()=>{ if(!material.current){void operate.current('rec-start');} };
    const options=()=>{
      const button=host.querySelector<HTMLButtonElement>('[data-act=rec-opts]');
      if(!button || button.disabled){return;}
      if(unavailable){reload();}
      setAnchor(current=>current&&!unavailable?null:button);
    };
    const click=(event:MouseEvent)=>{
      const button=isElement(event.target)?event.target.closest('button'):null;
      if(!button||button.disabled){return;}
      const action=button.dataset.act;
      if(action==='rec-opts'){options();}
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
  },[host,unavailable,reload]);
  // The indicator has its own portal so it never replaces a focused button or the live clock.
  const destination=phase==='idle'?'':target?.name??'';
  useLayoutEffect(()=>{
    const node=slot('#kb-rec');
    node.dataset.state=phase;
    node.innerHTML=rec(phase,clock.current,destination);
    node.append(activity);
  },[phase,destination,activity]);
  useEffect(()=>{
    if(anchor && unavailable){report(unavailable);}
  },[anchor,unavailable]);
  useLayoutEffect(()=>{
    host.querySelectorAll('button').forEach(button=>{
      button.disabled=busy||(!material.current && !ready);
    });
  },[host,phase,destination,ready,busy]);
  useEffect(()=>{
    if(phase!=='on'){return;}
    const bins=new Float32Array(13);
    let timer=0;
    function tick(){
      const current=stream.current;
      if(!current||isPageHidden()){return;}
      const seconds=current.elapsed();
      if(seconds!==clock.current) {
        clock.current=seconds;
        const time=host.querySelector('.rec-clock');
        if(time) {time.textContent=formatClock(seconds);}
      }
      if(metering){current.analyse(bins); recordingLevel(bins);}
    }
    const change=()=>{
      clearInterval(timer);
      if(!isPageHidden()){ tick(); timer=window.setInterval(tick,metering?(look.motion==='calm'?400:100):1000); }
    };
    change();
    document.addEventListener('paper-visibility',change);
    return ()=>{clearInterval(timer);recordingLevel();document.removeEventListener('paper-visibility',change);};
  },[phase,host,look.motion,metering]);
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
    select({folder,library});
  }
  if(busy){return createPortal(<span role="status" aria-label={operation}><AnimalLoader size="icon"/></span>,activity);}
  if(!anchor || unavailable){return null;}
  const waiting=<AnimalLoader size="panel" label="Loading recording options…"/>;
  return <Popover anchor={anchor} onClose={()=>setAnchor(null)} align="end" className="recw" label="Recording options">
    <Suspense fallback={waiting}>
      {target?<Options phase={phase} current={target} start={()=>void operate.current('rec-start')} choose={choose}/>:waiting}
    </Suspense>
  </Popover>;
}
