import { useEffect, useRef, useState } from 'react';
import { formatDate, get, Icon, send, toast } from '../core';
import { AnimalLoader } from '../shared/AnimalLoader';
import { RequestError } from '../shared/network';
import type { KbGraphEntry, KbGraphHistory } from '../types';
import { useJob } from './controls';
import { MeForm } from './MeForm';
import { meError, staleRevision } from './meErrors';
import { AREA, STATUS } from './paperObjects';

type Mode = 'why'|'edit'|'history'|'forget';
export type Open = { item: KbGraphEntry; mode: Mode };
export const base = '/kb/me/entries';

function scope(item:KbGraphEntry) {
  const limited = item.area === 'practice' ? 'This deck only' : 'This chat only';
  return AREA[item.area]+(item.scoped ? ' · '+limited : '');
}

function source(item:KbGraphEntry) {
  if (item.kind==='observed') {return 'Observed by SKAZ';}
  if (item.origin==='agent' || item.kind==='legacy_import' || item.kind==='procedure') {return 'Imported';}
  if (item.origin==='restore') {return 'Restored';}
  return item.depends_on_chat ? 'Declared in chat' : 'Declared by you';
}

function History({ path, item, restore, disabled }: {
  path:string; item:KbGraphEntry; restore:(revision:number)=>void; disabled:boolean;
}) {
  const [history, setHistory] = useState<KbGraphHistory>();
  const [readError, setError] = useState('');
  useEffect(() => {
    let current = true;
    get<KbGraphHistory>(path+'/history').then(
      data => { if (current) {setHistory(data);} },
      (error:unknown) => { if (current) {setError(error instanceof RequestError && error.status===404
        ? meError(error) : 'Couldn’t load the history.');} },
    );
    return () => {current = false;};
  }, [path]);
  if (readError) {return <p role="alert">{readError}</p>;}
  if (!history) {return <AnimalLoader size="panel" label="Loading history…"/>;}
  return <ol className="s51-me__h">{history.versions.slice().sort((a,b)=>b.revision-a.revision).map(version=>{
    const current = version.revision===item.revision;
    const date = version.created_at && new Date(version.created_at);
    const observed = version.kind==='observed';
    return <li key={version.revision}>
      <div className="t-meta">
        {current?'Current':'Earlier'}
        {date && Number.isFinite(date.getTime()) && <time dateTime={date.toISOString()}>
          {formatDate(date,{month:'short',day:'numeric',year:'numeric'})}
        </time>}
      </div>
      <div>
        <p>{version.text}</p>
        <p className="t-meta">{scope(version)} · {source(version)}</p>
        <p>{version.why}</p>
        {observed && typeof version.choices==='number' && typeof version.sessions==='number' && <p className="t-meta">
          {version.choices} {version.choices===1?'choice':'choices'} · {version.sessions} {version.sessions===1?'session':'sessions'}
        </p>}
        {!current && !observed && item.kind!=='observed' && version.restore_allowed &&
          <button type="button" className="btn line sm" disabled={disabled} onClick={()=>restore(version.revision)}>Restore</button>}
      </div>
    </li>;
  })}</ol>;
}

export function Entry({ item: initial, mode, onOpen, refresh, disabled, editedRevision, removed: missing }: {
  item:KbGraphEntry; mode?:Mode; onOpen:(mode?:Mode)=>void; refresh:()=>void; disabled:boolean;
  editedRevision?:number; removed?:boolean;
}) {
  const {busy,run}=useJob();
  const [latest,setLatest]=useState<KbGraphEntry>();
  const [failure,setFailure]=useState<unknown>();
  const trigger=useRef<HTMLButtonElement>(null);
  const removed=missing || (failure instanceof RequestError && failure.status===404);
  const locked=disabled || busy || removed;
  const item=latest && latest.revision>initial.revision ? latest : initial;
  const changed=latest || (mode==='edit' && editedRevision!==item.revision);
  const observed=item.kind==='observed';
  const path=base+'/'+encodeURIComponent(item.id);
  function open(next?:Mode) {
    if (busy) {return;}
    setFailure(undefined);
    if (removed) {refresh();onOpen();return;}
    onOpen(next);
    if (!next || next==='why') {trigger.current?.focus();}
  }
  function change(action:()=>Promise<void>,message:string) {
    if (locked) {return;}
    run(async()=>{
      setFailure(undefined);
      try {
        await action();
        onOpen();
        toast(message,'ok');
        refresh();
      } catch (error) {
        if (!staleRevision(error)) {setFailure(error);return;}
        // Do not replace the mounted form. Compare the draft to the new revision first.
        try {setLatest(await get<KbGraphEntry>(path));} catch (readError) {setFailure(readError);}
      }
    });
  }
  const expected_revision=item.revision;
  const cancel=<button type="button" className="btn ghost sm" disabled={busy} onClick={()=>open('why')}>Cancel</button>;
  return <>
    <div className={'set-row s51-me'+(mode?' is-open':'')} data-row={'me-'+item.id}>
      <button ref={trigger} type="button" className="s51-me__l" aria-expanded={!!mode}
        onClick={()=>open(mode?undefined:'why')}>
        <b>{item.text}</b><small>{scope(item)} · <span className={item.status==='conflict'?'s51-warn':undefined}>{STATUS[item.status]}</span></small>
      </button>
    </div>
    {mode && <div className="s51-me__in" onKeyDown={event=>{
      if(event.key==='Escape'){event.stopPropagation();open(mode==='why'?undefined:'why');}
    }}>
      {missing ? <p role="alert">This entry was removed. Close it to see the updated list.</p>
        : failure!==undefined ? <p role="alert">{meError(failure)}</p> : changed && <p role="alert">This entry changed.
          Review the saved version before trying again. <b>{item.text}</b> · {scope(item)} · {STATUS[item.status]}</p>}
      {mode==='edit' ? <MeForm entry={item} disabled={locked} busy={busy} onCancel={()=>open('why')}
        onSave={body=>change(()=>send('PATCH',path,{expected_revision,...body}),observed?'Correction saved.':'Entry saved.')}/>
      : mode==='history' ? <>
        <History key={item.revision} path={path} item={item} disabled={locked}
          restore={revision=>change(()=>send('POST',path+'/restore',{revision,expected_revision}),'Version restored.')}/>
        <div className="s51-me__a"><button type="button" className="btn ghost sm" disabled={busy} onClick={()=>open('why')}>Back</button></div>
      </> : mode==='forget' ? <>
        <p>Forget this {observed?'pattern and its evidence':'entry and its history'}? This can’t be undone. Existing conversations may still contain
          details already sent to the provider. Start a new chat for a fresh context.</p>
        <div className="s51-me__a"><button type="button" className="btn danger sm" disabled={locked}
          onClick={()=>change(()=>send('DELETE',path,undefined,{expected_revision}),'Removed from Me.')}>Forget</button>{cancel}</div>
      </> : <>
        <p>{item.why}</p>
        <p className="t-meta">{source(item)}</p>
        <div className="s51-me__a">
          <button type="button" className="btn line sm" disabled={locked} onClick={()=>open('edit')}>
            <Icon name="pencil"/>{observed?'Correct':'Edit'}
          </button>
          <button type="button" className="btn line sm" disabled={locked}
            onClick={()=>change(()=>send('PATCH',path,{expected_revision,enabled:!item.enabled}),'Access updated.')}>
            {item.enabled?'Disable':'Enable'}
          </button>
          {!item.snapshot_only && <button type="button" className="btn line sm" disabled={locked} onClick={()=>open('history')}>
            <Icon name="history"/>History
          </button>}
          <button type="button" className="btn ghost sm s51-danger" disabled={locked} onClick={()=>open('forget')}>Forget…</button>
        </div>
      </>}
    </div>}
  </>;
}
