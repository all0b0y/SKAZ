import { useState } from 'react';
import { formatDate, get, go, Icon, invalidate, send, toast, useData } from '../core';
import type { KbMemory, KbMemoryFact, KbMemoryNight } from '../types';
import { Failure, Row, Switch, useJob, useProgress } from './controls';

const KEY = 'settings:memory', PATH = '/kb/memory';
const SHOWN = 8;
const KIND = {fact:'Fact', rule:'How to answer', plan:'Plan', habit:'Habit'} as const;
const CHANGE = {merged:'Repeated', replaced:'Out of date', erased:'Not needed', habit:'New habit'} as const;
const day = (value: string) => formatDate(new Date(value), {month:'short', day:'numeric', year:'numeric'});

export const useMemory = () => useData(KEY, () => get<KbMemory & {next_try_at?: unknown}>(PATH));
function retryTime(value: unknown) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d/u.test(value)) {return;}
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toLocaleTimeString('en-GB', {hour:'2-digit', minute:'2-digit'}) : undefined;
}
export const refreshMemory = () => invalidate(KEY);

/** Separate from the entries above: SKAZ notes this itself, and the user only corrects it. */
export function MemorySwitch({ me }: { me: boolean }) {
  const memory = useMemory();
  const { busy, run } = useJob();
  const data = memory.data;
  const hint = memory.error ? 'Couldn’t load this setting.' : !me ? 'Turned off together with Me.'
    : 'SKAZ notes what each chat was about and what you said about yourself, and tidies it once a day. Uses your Memory model.';
  return <Row id="chat-memory" label="Remember from chats" hint={hint}>
    {memory.error ? <button type="button" className="s51-link" onClick={memory.reload}>Try again</button>
      : <Switch label="Remember from chats" value={data?.enabled ?? false} disabled={busy || !data || !me}
        onChange={enabled => run(async () => {
          try { await send('PATCH', PATH, { enabled }); } finally { refreshMemory(); }
        })}/>}
  </Row>;
}

function Remembered({ fact, open, onOpen }: { fact: KbMemoryFact; open: boolean; onOpen: () => void }) {
  const { busy, run } = useJob();
  const times = fact.chats > 1 ? ` · in ${fact.chats} chats` : '';
  return <>
    <div className={'set-row s51-me' + (open ? ' is-open' : '')} data-row={`memory-${fact.id}`}>
      <button type="button" className="s51-me__l" aria-expanded={open} onClick={onOpen}>
        <b>{fact.text}</b><small>{KIND[fact.kind]} · {day(fact.said_at)}{times}</small>
      </button>
    </div>
    {open && <div className="s51-me__in">
      {fact.quote ? <p>You said: “{fact.quote}”</p> : <p>SKAZ noticed this in {fact.chats} chats. You didn’t say it.</p>}
      {fact.was && <p className="t-meta">Before: {fact.was}</p>}
      <p className="t-meta">{fact.chat_title}</p>
      <div className="s51-me__a">
        <button type="button" className="btn line sm" onClick={() => go('chats', {c:fact.chat_id})}><Icon name="message-circle"/>Open chat</button>
        <button type="button" className="btn ghost sm s51-danger" disabled={busy} onClick={() => run(async () => {
          try {
            await send('DELETE', `${PATH}/facts/${fact.id}`);
            toast('Forgotten. The chat itself stays.', 'ok');
          } finally { refreshMemory(); }
        })}>Forget</button>
      </div>
    </div>}
  </>;
}

function summary(night: KbMemoryNight): string {
  return (['merged', 'replaced', 'erased', 'habit'] as const).flatMap(change => {
    const count = night.changes.filter(item => item.change === change).length;
    return count ? [`${CHANGE[change]} ${count}`] : [];
  }).join(' · ');
}

function Night({ night, open, onOpen }: { night: KbMemoryNight; open: boolean; onOpen: () => void }) {
  const { busy, run } = useJob();
  return <>
    <div className={'set-row s51-me' + (open ? ' is-open' : '')} data-row={`night-${night.id}`}>
      <button type="button" className="s51-me__l" aria-expanded={open} onClick={onOpen}>
        <b>{day(night.at)}</b><small>{night.undone ? 'Undone' : summary(night)}</small>
      </button>
    </div>
    {open && <div className="s51-me__in">
      {night.changes.map((item, index) => <p key={index}><span className="t-meta">{CHANGE[item.change]}</span> {item.text}</p>)}
      {!night.undone && <div className="s51-me__a"><button type="button" className="btn line sm" disabled={busy}
        onClick={() => run(async () => {
          try {
            await send('POST', `${PATH}/nights/${night.id}/undo`);
            toast('Put back as it was.', 'ok');
          } finally { refreshMemory(); }
        })}><Icon name="undo-2"/>Undo</button></div>}
    </div>}
  </>;
}

export function Memory() {
  const memory = useMemory();
  const [open, setOpen] = useState('');
  const [all, setAll] = useState(false);
  const data = memory.data;
  useProgress(!!data?.enabled && data.waiting > 0, memory.reload, 60_000);
  if (!data) {return <Failure {...memory}/>;}
  const { facts, waiting } = data;
  const next = retryTime(data.next_try_at);
  const toggle = (key: string) => setOpen(now => now === key ? '' : key);
  const state = [`${data.episodes} ${data.episodes === 1 ? 'chat' : 'chats'} read`, waiting && `${waiting} waiting`]
    .filter(Boolean).join(' · ');
  return <div className={data.enabled ? undefined : 's51-meg is-off'}>
    <section className="set-g">
      <div className="s51-pv__h"><h3 className="set-grp">From your chats</h3><span className="t-meta">{state}</span></div>
      <p className="s51-sub">These notes come from chats. Forget here removes only this copy. A matching entry in
        What you told me stays until you forget it there. Search earlier chats can still find the original messages.</p>
      {data.enabled && data.problem && <p className="s51-sub" role="status">Reading is paused: {data.problem} SKAZ tries again {next ? 'at ' + next : 'within an hour'}.</p>}
      {facts.length ? <div className="set-list">
        {facts.slice(0, all ? undefined : SHOWN).map(fact => <Remembered key={fact.id} fact={fact}
          open={open === `fact-${fact.id}`} onOpen={() => toggle(`fact-${fact.id}`)}/>)}
      </div> : <p className="s51-sub">Nothing yet. SKAZ reads a chat ten minutes after its last message.</p>}
      {facts.length > SHOWN && !all && <button type="button" className="s51-link" onClick={() => setAll(true)}>Show all {facts.length}</button>}
    </section>
    {data.nights.length > 0 && <section className="set-g"><h3 className="set-grp">Tidied up</h3>
      <div className="set-list">{data.nights.map(night => <Night key={night.id} night={night}
        open={open === `night-${night.id}`} onOpen={() => toggle(`night-${night.id}`)}/>)}</div>
    </section>}
  </div>;
}
