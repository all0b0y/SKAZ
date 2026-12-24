import { useEffect, useRef, useState } from 'react';
import { Dialog, formatDate, get, Icon, invalidate, send, toast, useData } from '../core';
import { AnimalLoader } from '../shared/AnimalLoader';
import type { KbChatHistory, KbGraphEntries, KbGraphEntry, KbGraphHistory, KbGraphMe, KbMe } from '../types';
import { Failure, Row, Switch, useJob, useProgress } from './controls';
import { RequestError } from '../shared/network';
import { Memory, MemorySwitch, refreshMemory } from './Memory';

import { AREA as areas, STATUS } from './paperObjects';
const states = {...STATUS, needs_context:'Needs context'};
type Mode = 'why'|'edit'|'history'|'forget';
type Open = { id: string; mode: Mode };
const base = '/kb/me/entries';

function History({ id }: { id: string }) {
  const [history, setHistory] = useState<KbGraphHistory>();
  const [error, setError] = useState('');
  useEffect(() => {
    let current = true;
    get<KbGraphHistory>(base + '/' + encodeURIComponent(id) + '/history')
      .then(data => { if (current) {setHistory(data);} }, () => { if (current) {setError('Couldn’t load the history.');} });
    return () => { current = false; };
  }, [id]);
  if (!history && !error) {return <AnimalLoader size="panel" label="Loading history…"/>;}
  return <>{error && <p role="alert">{error}</p>}
    <ol className="s51-me__h">{history?.versions.slice().reverse().map((entry,i) =>
      <li key={i}><time>{i === history.versions.length - 1 ? 'Now' : entry.created_at ?
        formatDate(new Date(entry.created_at),{month:'short',day:'numeric'}) : 'Before'}</time><span>{entry.text}</span></li>)}</ol>
  </>;
}

function Entry({ item: initial, mode, onOpen, refresh, disabled }: {
  item: KbGraphEntry; mode?: Mode; onOpen: (mode?: Mode) => void; refresh: () => void; disabled: boolean;
}) {
  const { busy, run } = useJob();
  const [latest, setLatest] = useState<KbGraphEntry>();
  const item = latest ?? initial;
  const field = useRef<HTMLTextAreaElement>(null);
  const title = areas[item.area];
  const status = states[item.status];
  const observed = item.kind === 'observed';
  const path = base + '/' + encodeURIComponent(item.id);
  async function change(action: () => Promise<void>) {
    try {
      await action();
      refresh();
    } catch (error) {
      if (!(error instanceof RequestError) || error.status !== 409) {throw error;}
      // Preserve the mounted textarea and let the user compare before explicitly retrying.
      setLatest(await get<KbGraphEntry>(path));
    }
  }
  function save() {
    const text = field.current?.value.trim();
    if (!text) { field.current?.focus(); return; }
    run(() => change(async () => {
      await send('PATCH',path,{expected_revision:item.revision, text});
      toast('Entry saved.', 'ok');
    }));
  }
  function forget() {
    run(() => change(async () => {
      await send('DELETE',path,undefined,{expected_revision:item.revision});
      toast('Entry removed from Me.', 'ok');
    }));
  }
  const cancel = <button type="button" className="btn ghost sm" disabled={busy} onClick={() => onOpen('why')}>Cancel</button>;
  return <>
    <div className={'set-row s51-me' + (mode ? ' is-open':'')} data-row={'me-' + item.id}>
      <button type="button" className="s51-me__l" aria-expanded={!!mode} onClick={() => onOpen(mode === 'why' ? undefined:'why')}>
        <b>{item.text}</b><small>{title} · <span className={item.status === 'conflict' ? 's51-warn' : undefined}>{status}</span></small>
      </button>
    </div>
    {mode && <div className="s51-me__in">
      {latest && (mode === 'edit' || mode === 'forget') && <p role="alert">This entry changed.
        Review the saved version before trying again. <b>{latest.text}</b></p>}
      {mode === 'edit' ? <>
        <textarea autoFocus className="s51-me__ed" rows={2} ref={field} aria-label="Edit entry" defaultValue={item.text}/>
        <div className="s51-me__a"><button type="button" className="btn fill sm" disabled={busy || disabled} onClick={save}>Save</button>{cancel}</div>
      </> : mode === 'history' ? <>
        <History id={item.id}/><div className="s51-me__a"><button type="button" className="btn ghost sm" onClick={() => onOpen('why')}>Back</button></div>
      </> : mode === 'forget' ? <>
        <p>Forget this entry and its history? This can’t be undone. Existing conversations may still contain
          details already sent to the provider. Start a new chat for a fresh context.</p>
        <div className="s51-me__a"><button type="button" className="btn danger sm" disabled={busy || disabled} onClick={forget}>Forget</button>{cancel}</div>
      </> : <>
        <p>{item.why}</p>
        <p className="t-meta">{observed ? 'Observed by SKAZ' : item.origin === 'agent' || item.kind === 'legacy_import' ? 'Imported':'Declared by you'} · {title} · {status}</p>
        <div className="s51-me__a">
          {!observed && <button type="button" className="btn line sm" onClick={() => onOpen('edit')}><Icon name="pencil"/>Edit</button>}
          <button type="button" className="btn line sm" onClick={() => onOpen('history')}><Icon name="history"/>History</button>
          <button type="button" className="btn ghost sm s51-danger" onClick={() => onOpen('forget')}>Forget…</button>
        </div>
      </>}
    </div>}
  </>;
}

// Keep personal text only on the mounted sheet, and discard it after a revision change.
function Entries({ revision, refresh, disabled, learn }: { revision: number; refresh: () => void; disabled: boolean; learn: boolean }) {
  const [entries, setEntries] = useState<Array<KbGraphEntry>>([]);
  const [next, setNext] = useState<number|null>(0);
  const [open, setOpen] = useState<Open>();
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState(false);
  const more = useRef<HTMLDivElement>(null);
  const { run, busy } = useJob();
  useEffect(() => {
    const el = more.current;
    if (!el || next === null || error) {return;}
    let current = true;
    const observer = new IntersectionObserver(results => {
      if (!results.some(r => r.isIntersecting)) {return;}
      observer.disconnect();
      get<KbGraphEntries>(base,{offset:next, limit:40}).then(page => {
        if (!current) {return;}
        setEntries(prev => [...prev,...page.entries]);
        setNext(page.next_offset);
      }, () => { if (current) {setError(true);} });
    }, {rootMargin:'320px'});
    observer.observe(el);
    return () => { current = false; observer.disconnect(); };
  }, [next, error]);
  function render(item: KbGraphEntry) {
    return <Entry key={item.id} item={item} disabled={disabled || busy} refresh={refresh}
      mode={open?.id === item.id ? open.mode : undefined} onOpen={mode => setOpen(mode && {id:item.id,mode})}/>;
  }
  return <>
    <section className="set-g">
      <div className="s51-pv__h"><h3 className="set-grp">What you told me</h3>
        <button type="button" className="btn line sm" aria-expanded={adding} onClick={() => setAdding(!adding)}><Icon name="plus"/>Add</button></div>
      {adding && <form className="s51-me-add" onSubmit={e => {
        e.preventDefault();
        const fields = new FormData(e.currentTarget);
        const text = String(fields.get('text') || '').trim();
        if (!text) {return;}
        run(async () => {
          try {
            await send('POST',base,{expected_revision:revision, text, area:fields.get('area')});
            setAdding(false);
            toast('Entry saved.', 'ok');
          } finally { refresh(); }
        });
      }}>
        <textarea rows={2} autoFocus placeholder="Something SKAZ should know or how to work with you" aria-label="New entry" name="text" required/>
        <span className="set-sel-w"><select name="area" aria-label="Area">{Object.entries(areas).map(([v,n]) => <option key={v} value={v}>{n}</option>)}</select><Icon name="chevron-down"/></span>
        <button type="submit" className="btn fill sm" disabled={busy || disabled}>Save</button>
      </form>}
      <div className="set-list">{entries.filter(e => e.kind !== 'observed').map(render)}</div>
    </section>
    <section className="set-g"><h3 className="set-grp">Patterns</h3>
      <div className="set-list">{learn ? entries.filter(e => e.kind === 'observed').map(render) : <p className="s51-sub">No patterns here. Learning is off.</p>}</div>
      {next !== null && <div ref={more} style={{height:1}}/>}
      {error && <button type="button" className="s51-link" onClick={() => setError(false)}>Couldn’t read entries. Try again</button>}
    </section>
  </>;
}

const controls = [
  ['study','Learn from Study','Notice choices such as trying a problem before opening the walkthrough.'],
  ['chat','Learn from Chat','Notice actions in new turns, such as returning to the original question.'],
  ['personal','Use personal facts','Separate from instructions and observed patterns.'],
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
  const [erase, setErase] = useState(false);
  const { busy, run } = useJob();
  const data = me.data && 'revision' in me.data ? me.data : undefined;
  useProgress(data?.status === 'migrating' && !me.error, () => { if (!me.loading) {me.reload();} });
  if (!me.error && (!me.data || data?.status === 'migrating')) {
    return <AnimalLoader size="panel" label={data ? 'Preparing ME Graph…' : 'Loading Me…'}/>;
  }
  if (!data || data.status !== 'ready') {return <><Failure {...me}/>{me.data && <p className="s51-sub">
    ME Graph is unavailable.
    {data?.status === 'recovery_required' && <button type="button" className="s51-link" disabled={busy} onClick={() => run(async () => {
      await send('POST','/kb/me/retry'); me.reload();
    })}>Try again</button>}</p>}</>;}
  const learn = data.study || data.chat;
  const summary = !learn ? 'Learning off' : data.study && data.chat ? 'Study and Chat on' : data.study ? 'Study only':'Chat only';
  const disabled = busy || me.loading;
  function update(key: 'enabled'|'study'|'chat'|'personal', value: boolean) {
    run(async () => {
      try { await send('PUT',key === 'enabled' ? '/kb/me':'/kb/me/learning',{expected_revision:data?.revision,[key]:value}); }
      finally { refresh(); refreshMemory(); }
    });
  }
  return <>
    <Failure {...me}/>
    <section className="set-g"><div className="set-list">
      <Row id="me-enabled" label="Use Me in chats" hint={data.enabled ? 'What shapes your answers in chat.' : 'Personalization is off.'}>
        <Switch label="Use Me in chats" value={data.enabled} disabled={disabled} onChange={v => update('enabled',v)}/>
      </Row>
      <EarlierChats/>
      <MemorySwitch me={data.enabled}/>
    </div></section>
    <div className={'s51-meg' + (data.enabled ? '' : ' is-off')}>
      <Entries key={data.revision} revision={data.revision} refresh={refresh} disabled={disabled} learn={learn}/>
      <Memory/>
      <section className="set-g"><div className="s51-pv__h"><h3 className="set-grp">Access &amp; learning</h3><span className="t-meta">{summary}</span></div>
        <div className="set-list">{controls.map(([key,label,hint]) => <Row key={key} label={label} hint={hint}>
          <Switch label={label} value={data[key]} disabled={disabled || !data.enabled} onChange={v => update(key,v)}/>
        </Row>)}
          <Row label="Erase Me data" hint="Remove entries, observations, what SKAZ noted from chats and their history.">
            <button type="button" className="btn ghost sm s51-danger" onClick={() => setErase(true)}>Erase…</button>
          </Row>
        </div>
      </section>
    </div>
    {erase && <Dialog title="Erase Me data?" onClose={() => !busy && setErase(false)}>
      <p>Every entry, every observation, everything noted from your chats and their history are removed. The chats stay. Agents start without knowing you. This can’t be undone.</p>
      <div className="dialog__foot"><button type="button" className="btn ghost" onClick={() => setErase(false)}>Cancel</button>
        <button type="button" className="btn danger" disabled={disabled} onClick={() => run(async () => {
          try {
            await send('DELETE','/kb/me/data',undefined,{expected_revision:data.revision});
            setErase(false); toast('Me data erased');
          } finally { refresh(); refreshMemory(); }
        })}>Erase</button>
      </div>
    </Dialog>}
  </>;
}
