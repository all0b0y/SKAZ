import { useState } from 'react';
import { Icon } from '../core';
import type { KbGraphEntry } from '../types';
import { AREA } from './paperObjects';

type Area = KbGraphEntry['area'];
type EntryChange = {text:string; area:Area; independent?:boolean};

// Mirror policy.entry_size for immediate feedback. The API decides final eligibility.
function sizeOf(text:string, area:Area, procedure:boolean) {
  if (area==='practice' || (procedure && area!=='personal')) {
    const escaped=text.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
    return {size:new TextEncoder().encode('- '+escaped).length,limit:2400,unit:'bytes'};
  }
  return {size:Array.from(text).length,limit:3600,unit:'characters'};
}

export function MeForm({entry, disabled, busy, onSave, onCancel}:{
  entry?:KbGraphEntry; disabled:boolean; busy:boolean;
  onSave:(change:EntryChange)=>void; onCancel:()=>void;
}) {
  const correction=entry?.kind==='observed';
  const [text,setText]=useState(correction?'':entry?.text ?? '');
  const [area,setArea]=useState<Area>(entry?.area ?? 'chat');
  const [independent,setIndependent]=useState(false);
  const clean=text.trim();
  const {size,limit,unit}=sizeOf(clean,area,entry?.kind==='procedure');
  const replaced=entry?.depends_on_chat && clean!==entry.text && !!clean;
  const overLimit=Array.from(clean).length>20_000;
  const blocked=disabled || busy || !clean || overLimit || (correction && size>limit);
  return <form className="s51-me-add" onKeyDown={event=>{
    if (event.key==='Escape' && !event.nativeEvent.isComposing) {
      event.stopPropagation();
      if (!busy) {onCancel();}
    }
  }} onSubmit={event=>{
    event.preventDefault();
    if (!blocked) {onSave({text:clean,area,...(replaced && independent && {independent:true})});}
  }}>
    {correction && <p>The new rule will replace this pattern in {AREA[area]}. You can turn the pattern back on later.</p>}
    <textarea rows={2} autoFocus placeholder="Something SKAZ should know or how to work with you"
      aria-label={correction?'Correction':entry?'Edit entry':'New entry'} name="text" required readOnly={busy}
      value={text} onChange={event=>{setText(event.target.value);setIndependent(false);}}/>
    <p className={size>limit?'s51-warn':'t-meta'} aria-live="polite">
      {size} of {limit} {unit}{size>limit && <> · Shorten by {size-limit} to use this in answers.</>}
      {overLimit && ' Entries can contain up to 20,000 characters.'}
    </p>
    {entry?.depends_on_chat && !correction && <label>
      <input type="checkbox" checked={independent && !!replaced} disabled={busy || !replaced}
        onChange={event=>setIndependent(event.target.checked)}/>
      I rewrote this from scratch. Keep it if the original chat is deleted.
    </label>}
    <div className="s51-me__a">
      {!correction && <span className="set-sel-w">
        <select name="area" aria-label="Area" disabled={busy} value={area}
          onChange={event=>{
            const value=event.target.value;
            if (value==='chat'||value==='practice'||value==='personal') {setArea(value);}
          }}>
          {Object.entries(AREA).filter(([key])=>!entry?.scoped || (key==='practice')===(entry.area==='practice'))
            .map(([key,label])=><option key={key} value={key}>{label}</option>)}
        </select><Icon name="chevron-down"/>
      </span>}
      <button type="submit" className="btn fill sm" disabled={blocked} onMouseDown={e=>e.preventDefault()}>Save</button>
      <button type="button" className="btn ghost sm" disabled={busy} onClick={onCancel}>Cancel</button>
    </div>
  </form>;
}
