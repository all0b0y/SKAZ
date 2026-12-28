import { useState } from 'react';
import type { ReactNode } from 'react';
import { Dialog } from '../core';
import { AnimalLoader } from '../shared/AnimalLoader';
import type { PageName } from './data';

export type EditProps = {
  title:string; submit:string; enabled:boolean; save:()=>Promise<string | undefined>; close:()=>void; children:ReactNode;
};

export function ChoiceDialog({title,submit,close,enabled,save,children,done,fallback}: EditProps & {
  done:(target?:string)=>void; fallback:string;
}) {
  const [pending, wait] = useState(false);
  const [error, fail] = useState('');
  const cancel = () => {if (!pending) {close();}};
  async function apply() {
    if (!enabled || pending) {return;}
    wait(true);
    try {
      const target = await save();
      close();
      done(target);
    } catch (error_) {
      fail(error_ instanceof Error ? error_.message : fallback);
      wait(false);
    }
  }
  return <Dialog title={title} onClose={cancel}>
    <form onSubmit={e => {e.preventDefault(); void apply();}}>
      {children}
      {error && <p className="t-meta" role="alert">{error}</p>}
      <div className="dialog__foot">
        <button type="button" className="btn ghost" disabled={pending} onClick={cancel}>Cancel</button>
        <button type="submit" className="btn fill" disabled={!enabled || pending}>{pending && <AnimalLoader size="icon"/>}{submit}</button>
      </div>
    </form>
  </Dialog>;
}

export function SearchChoices({name,label,placeholder,empty,text,set,id,choose,items,loading,failed,footer}: {
  name:string; label:string; placeholder:string; empty:string; text:string; set:(s:string)=>void;
  id:string; choose:(s:string)=>void; items:ReadonlyArray<PageName>; loading:boolean; failed:boolean; footer:ReactNode;
}) {
  return <>
    <label className="r51n__l">{label}
      <input type="search" autoFocus value={text} placeholder={placeholder} maxLength={255}
        onChange={event=>{set(event.target.value); choose('');}}/>
    </label>
    <div className="wk-topic-choices">
      {items.map(item=><label key={item.id}>
        <input type="radio" name={name} checked={id === item.id} onChange={()=>choose(item.id)}/>{item.title}
      </label>)}
      {!items.length && !loading && !failed && <p className="t-meta">{empty}</p>}
      {footer}
    </div>
  </>;
}
