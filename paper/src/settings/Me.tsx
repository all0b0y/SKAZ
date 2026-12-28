import { useEffect, useRef, useState } from 'react';
import { Dialog, get, Icon, invalidate, send, toast, useData } from '../core';
import { AnimalLoader } from '../shared/AnimalLoader';
import type { KbChatHistory, KbGraphEntries, KbGraphEntry, KbGraphMe, KbMe } from '../types';
import { Failure, Row, Switch, useJob, useProgress } from './controls';
import { meError, staleRevision } from './meErrors';
import { Memory, MemorySwitch, refreshMemory } from './Memory';

import { base, Entry } from './MeEntry';
import type { Open } from './MeEntry';
import { MeForm } from './MeForm';

// Add is scoped to this mounted profile, while the pages are scoped to the server revision.
function Entries({ revision, refresh, disabled, learn }: { revision: number; refresh: () => void; disabled: boolean; learn: boolean }) {
  const [page, setPage] = useState<KbGraphEntries>();
  const [open, setOpen] = useState<Open>();
  const [draft, setDraft] = useState<{revision:number; stale?:boolean}>();
  const [addError, setAddError] = useState('');
  const [pageError, setError] = useState(false);
  const add = useRef<HTMLButtonElement>(null);
  const more = useRef<HTMLDivElement>(null);
  const { run, busy } = useJob();
  const next = page === undefined ? 0 : page.next_offset;
  const loaded = page?.entries ?? [];
  // The editor keeps its own place in the list until its new page is available.
  const editing = open?.mode === 'edit' ? open.item : undefined;
  const missing = editing && !loaded.some(row => row.id === editing.id);
  const entries = missing ? [...loaded, editing] : loaded;
  const [listRevision,setListRevision] = useState(revision);
  if (listRevision !== revision) {
    setListRevision(revision);
    setPage(undefined);
    setError(false);
    if (!editing) {setOpen(undefined);}
  }
  useEffect(() => {
    const el = more.current;
    if (!el || next === null || pageError) {return;}
    let current = true;
    let started = false;
    const observer = new IntersectionObserver(results => {
      if (started || !current || !results.some(r => r.isIntersecting)) {return;}
      started = true;
      observer.disconnect();
      get<KbGraphEntries>(base,{offset:next, limit:40}).then(data => {
        if (!current) {return;}
        setPage(prev => ({entries:[...(prev?.entries ?? []),...data.entries],next_offset:data.next_offset}));
      }, () => { if (current) {setError(true);} });
    }, {rootMargin:'320px'});
    observer.observe(el);
    return () => { current = false; observer.disconnect(); };
  }, [next, pageError, revision]);
  const waiting = draft?.stale && draft.revision === revision;
  const patterns = entries.filter(item => item.kind==='observed');
  function render(item: KbGraphEntry) {
    const selected = open?.item.id === item.id ? open : undefined;
    return <Entry key={item.id} item={item} disabled={disabled || busy} refresh={refresh}
      mode={selected?.mode} editedRevision={selected?.item.revision} removed={!!selected && missing && next===null}
      onOpen={mode => setOpen(mode && {item,mode})}/>;
  }
  return <>
    <section className="set-g">
      <div className="s51-pv__h"><h3 className="set-grp">What you told me</h3>
        <button ref={add} type="button" className="btn line sm" aria-expanded={!!draft} disabled={busy} onClick={() => {
          setAddError('');
          setDraft(draft ? undefined : {revision});
        }}><Icon name="plus"/>Add</button></div>
      {draft && <>
        <MeForm busy={busy} disabled={disabled || !!waiting}
          onCancel={()=>{setDraft(undefined); add.current?.focus();}} onSave={body=>{
          const expected = draft.stale ? revision : draft.revision;
          run(async () => {
            setAddError('');
            try {
              await send('POST',base,{expected_revision:expected,...body});
              setDraft(undefined);
              toast('Entry saved.', 'ok');
              refresh();
            } catch (error) {
              setAddError(meError(error));
              if (staleRevision(error)) {setDraft({revision:expected,stale:true}); refresh();}
            }
          });
        }}/>
        {addError && <p role="alert">{addError}</p>}
      </>}
      <div className="set-list">{entries.filter(e => e.kind !== 'observed').map(render)}</div>
    </section>
    <section className="set-g"><h3 className="set-grp">Patterns</h3>
      {!learn && <p className="s51-sub">Learning is off. You can still review or forget saved patterns.</p>}
      <div className="set-list">{patterns.map(render)}</div>
      {next === null && !pageError && !patterns.length && <p className="s51-sub">No patterns saved.</p>}
      {next !== null && !pageError && <div ref={more} role="status" className="s51-sub">Loading entries…</div>}
      {pageError && <button type="button" className="s51-link" onClick={() => setError(false)}>Couldn’t read entries. Try again</button>}
    </section>
  </>;
}

const controls = [
  ['study','Learn from Study','Notice choices such as trying a problem before opening the walkthrough.'],
  ['chat','Learn from Chat','Notice actions in new turns, such as returning to the original question.'],
  ['personal','Use personal facts','When off, SKAZ also leaves exact copies of these personal facts from chat notes out of answers.'],
] as const;

function refresh() { invalidate('settings:me'); }

/** Separate from Me: it reads past chats and learns nothing about the user. */
function EarlierChats() {
  const key = 'settings:chat-history', path = '/kb/settings/chat-history';
  const setting = useData(key, () => get<KbChatHistory>(path));
  const { busy, run } = useJob();
  return <Row id="chat-history" label="Search earlier chats"
    hint={setting.error ? 'Couldn’t load this setting.' : 'Agents can look up what you discussed in other chats.'}>
    {setting.error ? <button type="button" className="s51-link" onClick={setting.reload}>Try again</button>
      : <Switch label="Search earlier chats" value={setting.data?.enabled ?? false} disabled={busy || !setting.data}
        onChange={enabled => run(async () => {
          try { await send('PUT', path, { enabled }); } finally { invalidate(key); }
        })}/>}
  </Row>;
}

export default function Me() {
  const me = useData('settings:me', () => get<KbGraphMe|KbMe>('/kb/me'));
  const data = me.data && 'revision' in me.data ? me.data : undefined;
  useProgress(data?.status === 'migrating' && !me.error, () => { if (!me.loading) {me.reload();} });
  if (!me.error && (!me.data || data?.status === 'migrating')) {
    return <AnimalLoader size="panel" label={data ? 'Preparing ME Graph…' : 'Loading Me…'}/>;
  }
  return <>
    <Failure {...me}/>
    {data ? <MePanel key={data.generation} data={data} loading={me.loading || !!me.error}/>
      : <><p className="s51-sub">ME Graph is unavailable.</p><EarlierChats/></>}
  </>;
}

// The library change notification clears the snapshot, unmounting all pending decisions.
function MePanel({data,loading}:{data:KbGraphMe; loading:boolean}) {
  const [notice, setNotice] = useState('');
  const [erase, setErase] = useState<{revision:number}|{token:string}>();
  const [erasing, setErasing] = useState(false);
  const { busy, run } = useJob();
  const disabled = busy || loading;
  const recovering = data.status === 'recovery_required';
  const token = data.recovery_token;
  const confirmation = erase && <Dialog title="Erase Me data?" onClose={() => !busy && setErase(undefined)}>
    <p>Remove all entries, observations, facts and episodes from chats, their versions, undo history and cleanup records.
      Chats stay. Earlier messages won’t be processed again. This can’t be undone.</p>
    <p>Learning from Study and Chat will be off. {'token' in erase &&
      'You’ll also need to turn on Use Me in chats and Use personal facts again if you want them.'}</p>
    <div className="dialog__foot">
      <button type="button" className="btn ghost" disabled={busy} onClick={() => setErase(undefined)}>Cancel</button>
      <button type="button" className="btn danger" disabled={disabled} onClick={() => run(async () => {
        setErasing(true);
        setNotice('');
        try {
          // Confirm only the state that was shown when the user opened this dialog.
          if ('token' in erase) {
            await send('POST','/kb/me/recovery/reset',{token:erase.token});
          } else {
            await send('DELETE','/kb/me/data',undefined,{expected_revision:erase.revision});
          }
          toast('Me data erased', 'ok');
        } catch (error) {
          setNotice(meError(error));
        } finally {
          setErase(undefined);
          refreshMemory();
          refresh();
          setErasing(false);
        }
      })}>Erase</button>
    </div>
  </Dialog>;
  if (recovering) {return <>
    <section className="set-g">
      <p className="s51-sub">{data.erase_pending ? 'Memory erasure is unfinished.' : 'ME Graph is unavailable.'}
        {' '}Chats still work without personalization.</p>
      {notice && <p role="alert">{notice}</p>}
      <div className="s51-me__a">
        <button type="button" className="btn line sm" disabled={busy} onClick={() => run(async () => {
          setNotice('');
          try {await send('POST','/kb/me/retry');}
          catch (error) {setNotice(meError(error));}
          finally {refresh();refreshMemory();}
        })}>Try again</button>
        {token && !data.erase_pending && <button type="button" className="btn ghost sm s51-danger"
          disabled={disabled} onClick={()=>setErase({token})}>Erase memory and start over…</button>}
      </div>
    </section>
    <div className="set-list"><EarlierChats/></div>
    {confirmation}
  </>;}
  const learn = data.study || data.chat;
  const summary = !learn ? 'Learning off' : data.study && data.chat ? 'Study and Chat on' : data.study ? 'Study only':'Chat only';
  function update(key: 'enabled'|'study'|'chat'|'personal', value: boolean) {
    run(async () => {
      setNotice('');
      try { await send('PUT',key === 'enabled' ? '/kb/me':'/kb/me/learning',{expected_revision:data?.revision,[key]:value}); }
      catch (error) {setNotice(meError(error));}
      finally { refresh(); refreshMemory(); }
    });
  }
  return <>
    {notice && <p role="alert">{notice}</p>}
    <section className="set-g"><div className="set-list">
      <Row id="me-enabled" label="Use Me in chats" hint={data.enabled ? 'What shapes your answers in chat.' : 'Personalization is off.'}>
        <Switch label="Use Me in chats" value={data.enabled} disabled={disabled} onChange={v => update('enabled',v)}/>
      </Row>
      <EarlierChats/>
      {!erasing && <MemorySwitch me={data.enabled}/>}
    </div></section>
    <div className={'s51-meg' + (data.enabled ? '' : ' is-off')}>
      {!erasing && <Entries revision={data.revision} refresh={refresh} disabled={disabled} learn={learn}/>}
      {!erasing && <Memory/>}
      <section className="set-g"><div className="s51-pv__h"><h3 className="set-grp">Access &amp; learning</h3><span className="t-meta">{summary}</span></div>
        <div className="set-list">{controls.map(([key,label,hint]) => {
          const previous = key==='study' ? data.study_previous : key==='chat' ? data.chat_previous : null;
          const explanation = typeof previous!=='boolean' ? hint :
            'Previously '+(previous?'on':'off')+'. Learning is paused because your earlier choice could not be verified.';
          return <Row key={key} label={label} hint={explanation}>
            {typeof previous==='boolean' && <button type="button" className="s51-link" aria-label={'Keep '+label+' off'}
              disabled={disabled || !data.enabled} onClick={()=>update(key,false)}>Keep off</button>}
            <Switch label={label} value={data[key]} disabled={disabled || !data.enabled} onChange={v => update(key,v)}/>
          </Row>;
        })}
          <Row label="Erase Me data" hint="Remove entries, observations, what SKAZ noted from chats and their history.">
            <button type="button" className="btn ghost sm s51-danger" disabled={disabled}
              onClick={() => setErase({revision:data.revision})}>Erase…</button>
          </Row>
        </div>
      </section>
    </div>
    {confirmation}
  </>;
}
