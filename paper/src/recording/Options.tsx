import { useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { api, get, Icon, invalidate, Popover, report, send, useData } from '../core';
import type { KbFolder, KbSpeechSettings } from '../types';
import { recordingOptions } from '../reference/rec';
import { ic } from '../reference/core';
import { getDevices, setDevices } from '../settings/device';
import { useFolders } from '../materials/catalog';
import {isElement,slot} from '../shared/dom';

type Props = {
  phase:'idle'|'paused'|'on';current:KbFolder;anchor:HTMLElement;
  close:()=>void;start:()=>void;choose:(folder:KbFolder)=>Promise<void>;
};

export default function Options({phase,current,anchor,start,choose,close}:Props) {
  const host=useRef<HTMLDivElement>(null);
  const {items,footer}=useFolders();
  const {data:devices}=useData('settings:devices',getDevices);
  const {data:settings}=useData('settings:speech',()=>get<KbSpeechSettings>('/kb/settings/speech'));
  const {data:mics}=useData('recording:mics',async()=>
    (await navigator.mediaDevices.enumerateDevices()).filter(d=>d.kind==='audioinput'));
  const [micro,setMicro]=useState<HTMLElement|null>(null);
  const [tail]=useState(()=>document.createElement('div'));
  const folders=items.some(f=>f.id===current.id)?items:[current,...items];
  const html=recordingOptions(phase,folders,{
    folder:current.id,system:!!devices?.systemAudio,
    mic:mics?.find(m=>m.deviceId===devices?.mic)?.label || 'Default microphone',
    lang:settings?.languages.join(', ')||'Auto',
  });
  useLayoutEffect(()=>{
    const node=host.current;
    if(!node){return;}
    const scroll=node.querySelector('.recp__folders')?.scrollTop ?? 0;
    node.innerHTML=html;
    const list=slot('.recp__folders',node);
    list.scrollTop=scroll;
    slot('.recp__new',list).before(tail);
    const toggle=node.querySelector<HTMLButtonElement>('[data-act=rec-sys]');
    if(toggle){toggle.disabled=!devices||!api.systemAudioSupported;}
    if(settings?.translate_by_default){
      const label=node.querySelectorAll('.recp__row small')[2];
      if(label){label.textContent=settings.translation_language;}
    }
  },[html,settings,devices,tail]);
  function add(button:HTMLElement){
    const edit=document.createElement('div');
    edit.className='recp__f recp__name';
    edit.innerHTML=ic('folder-plus')+'<input type="text" placeholder="Folder name, then Enter" aria-label="New folder name">';
    const input=edit.querySelector('input');
    if(!input){return;}
    button.replaceWith(edit);
    input.focus();
    input.onkeydown=e=>{
      if(e.key==='Escape'){ e.stopPropagation();edit.replaceWith(button);button.focus(); }
      if(e.key!=='Enter'||e.isComposing||!input.value.trim()){return;}
      input.disabled=true;
      void send<KbFolder>('POST','/kb/folders',{name:input.value.trim()})
        .then(async folder=>{invalidate('folders');await choose(folder);})
        .catch((error:unknown)=>{input.disabled=false;input.focus();report(error);});
    };
  }
  function click(target:EventTarget|null){
    const el=isElement(target)?target.closest<HTMLElement>('[data-act]'):null;
    if(!el){return;}
    const action=el.dataset.act;
    if(action==='rec-newfolder'){add(el);}
    if(action==='rec-start'){start();}
    if(action==='rec-mic'){setMicro(micro?null:el);}
    if(action==='rec-sys' && devices) {void setDevices({systemAudio:!devices.systemAudio}).catch(report);}
    if(action==='rec-folder'){
      const selected=folders.find(f=>f.id===el.dataset.id);
      if(selected){void choose(selected).catch(report);}
    }
  }
  return <Popover anchor={anchor} onClose={close} align="end" className="recw" label="Recording options">
    <div style={{display:'contents'}} ref={host} onClick={e=>click(e.target)}
      onKeyDown={e=>{if((e.key==='Enter'||e.key===' ')&&isElement(e.target)&&e.target.getAttribute('data-act')==='rec-mic'){e.preventDefault();click(e.target);}}}/>
    {createPortal(footer,tail)}
    {micro && <Popover anchor={micro} onClose={()=>setMicro(null)} label="Microphone" side="left">
      {[{deviceId:'',label:'Default microphone'},...(mics??[]).filter(m=>m.deviceId && m.deviceId!=='default')].map((device,i)=>
        <button type="button" key={device.deviceId} className="mi" role="menuitemradio" aria-checked={device.deviceId===(devices?.mic||'')}
          onClick={()=>{setMicro(null);void setDevices({mic:device.deviceId}).catch(report);}}>
          <span className="t">{device.label||'Microphone '+i}</span>
          {device.deviceId===(devices?.mic||'') && <Icon name="check" className="ck"/>}
        </button>)}
    </Popover>}
  </Popover>;
}
