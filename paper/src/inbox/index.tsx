import { isPageHidden } from '../shared/visibility';
import { AnimalLoader } from '../shared/AnimalLoader';
import { useEffect, useRef, useState } from 'react';
import type { MouseEvent } from 'react';
import { get, go, Icon, report, send, Side, useData, useLook, useRoute } from '../core';
import { Perch } from '../composer/Animals';
import { $, $$, plural } from '../reference/core';
import type { KbNotification as Notice, KbNotifyRule, KbNotifyRules } from '../types';
import { Decision } from './Decision';
import { Problems } from './Problems';
import { useProblems } from '../materials/problems';
import { hasTarget, open, path, refresh, useSection } from './data';
import { DAY, DAYS, OPEN, TONE, clearHTML, side } from './reference';
import { Figure, Strip } from '../shell/Strip';

const kinds: Array<KbNotifyRule['kind']> = ['decisions', 'materials_ready', 'connections', 'exports'];
const rulesPath = '/kb/settings/notifications';
const displayed = (n:Notice) => new Date(n.resolved_at ?? n.created_at);
const label = (n:Notice, now:number) => {
  const d = displayed(n);
  const age = Math.max(0, Math.floor((now - +d) / 60_000));
  const today = new Date(now);
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  if (d.toDateString() === today.toDateString()) {return !age ? 'Just now' :
    age < 60 ? age + ' min ago' : Math.floor(age / 60) + ' h ago';}
  if (d.toDateString() === yesterday.toDateString()) {return 'Yesterday';}
  return d.toLocaleDateString('en', {month:'short', day:'numeric'});
};
const solved = (n:Notice) => n.resolution === 'keep_both' || n.resolution === 'keep_link' ? 'Kept as it is' :
  n.resolution === 'fix_url' ? 'Link updated' : n.resolution === 'accept_all' ? 'Corrections reviewed' : 'Done';

function Log({items, focus, now}: {items: Array<Notice>; focus?:string; now:number}) {
  const days = new Map<string, Array<Notice>>(DAYS.map(day => [day, []]));
  const monday = new Date(now);
  monday.setDate(monday.getDate() - (monday.getDay() + 6) % 7);
  monday.setHours(0,0,0,0);
  for (const n of [...items].sort((a,b) => +displayed(b) - +displayed(a))) {
    const when = label(n,now);
    const day = displayed(n) < monday && DAY(when) === 'Earlier this week' ?
      displayed(n).toLocaleDateString('en', {day:'numeric', month:'long', year:'numeric'}) : DAY(when);
    if (!days.has(day)) {days.set(day, []);}
    days.get(day)?.push(n);
  }
  return <>{[...days].map(([day, list]) => list.length > 0 &&
    <section className="nb-day" key={day}><h3>{day}</h3><ol className="nb-log">
      {list.map(n => <li key={n.id} className={'nb-log__r' + (!n.read_at ? ' is-unread' : '')} data-id={n.id}
        data-tone={n.resolved_at ? '' : TONE[n.kind]} data-hl={n.id === focus || undefined}>
        <span className="nb-log__dot" aria-hidden="true"/>
        <div className="nb-log__t"><b>{n.title}</b><p>{n.body}</p>{n.resolved_at && <span className="nb-solved">{solved(n)}</span>}</div>
        <span className="nb-when">{label(n,now)}</span>
        {!n.resolved_at && OPEN[n.kind] && hasTarget(n) ?
          <button type="button" className="btn ghost sm" data-act="nb-open" data-id={n.id} onClick={() => void open(n).catch(report)}>{OPEN[n.kind]}</button> : <span/>}
      </li>)}
    </ol></section>)}</>;
}

function Clear() {
  const look = useLook();
  const problems = useProblems(true);
  if (problems.total) {return <p className="t-meta">No decisions are waiting.</p>;}
  if (!look.animals || !look.zoo.length) {return <div style={{display:'contents'}} dangerouslySetInnerHTML={{__html:clearHTML()}}/>;}
  return <div className="nb-clear">
    <Perch className="nb-clear__art p50" size={13} cell={5}/>
    <div><b>Nothing needs you</b><p>SKAZ asks here when a source and the wiki disagree, a link moves, or a recording has doubtful words.</p></div>
  </div>;
}

function Retry({feed}: {feed: ReturnType<typeof useSection>}) {
  return feed.error ? <p role="alert">{feed.error.message}<button type="button" className="btn ghost sm" onClick={feed.retry}>Retry</button></p> :
    <div ref={feed.marker} aria-hidden="true" style={{height:1}}/>;
}

export default function Notifications() {
  const {p} = useRoute();
  return <NotificationList key={p.n} p={p}/>;
}

function NotificationList({p}: {p:Record<string,string>}) {
  const [now] = useState(Date.now);
  const filter = p.f === 'updates' || p.f === 'decisions' ? p.f : 'all';
  const [openId, expand] = useState(p.n);
  const decisions = useSection('decisions', filter !== 'updates', p.n);
  const updates = useSection('updates', filter !== 'decisions', p.n);
  const rules = useData('notifications:rules', () => get<KbNotifyRules>(rulesPath));
  const data = decisions.data ?? updates.data;
  const waitingDecisions = filter !== 'updates' && !decisions.data && !decisions.error;
  const waitingUpdates = filter !== 'decisions' && !updates.data && !updates.error;
  const count = data?.requires_action ?? 0;
  const unread = data?.unread ?? 0;
  const page = useRef<HTMLDivElement>(null);
  const shown = useRef<string>();
  const saving = useRef(false);
  const latest = updates.items.find(n => !n.resolved_at && OPEN[n.kind] && hasTarget(n));
  const news = updates.data;
  const toggles = kinds.map(k => rules.data?.rules.some(rule => rule.kind === k && rule.on) ?? false);
  useEffect(() => {
    if (!p.n || !page.current || shown.current === p.n) {return;}
    const target = $('[data-id][data-hl]', page.current);
    if (target) { shown.current = p.n; target.scrollIntoView({block:'center'}); }
  }, [p.n, updates.data, decisions.data]);

  useEffect(() => {
    if (!news?.unread_updates) {return;}
    let timer:number;
    function schedule() {
      clearTimeout(timer);
      if (isPageHidden() || !news) {return;}
      timer = window.setTimeout(() => {
        if (page.current) {$$('.nb-log__r.is-unread', page.current).forEach(el => el.classList.add('is-fading'));}
        void send('POST', path + '/read-updates', {up_to_seq:news.cursor}).then(refresh, report);
      }, 2400);
    }
    schedule();
    document.addEventListener('paper-visibility', schedule);
    return () => { clearTimeout(timer); document.removeEventListener('paper-visibility', schedule); };
  }, [news]);
  async function toggle(i:number) {
    const kind = kinds[i];
    if (!kind || saving.current || !rules.data) {return;}
    saving.current = true;
    try {
      await send('PUT', rulesPath, {kind, on:!toggles[i]});
      rules.reload();
    } catch (error) { report(error); }
    finally { saving.current = false; }
  }
  function handle(event:MouseEvent) {
    const button = event.nativeEvent.composedPath().find((node):node is HTMLButtonElement =>
      'tagName' in node && node.tagName === 'BUTTON');
    if (!button) {return;}
    const {act, i, v} = button.dataset;
    if (act === 'nb-filter') {go('notifications', {f:v === 'all' ? undefined : v});}
    if (act === 'nb-rule') {void toggle(Number(i));}
  }
  function readAll() {
    if (data) {void send('POST','/kb/notifications/read', {up_to_seq:data.cursor}).then(refresh, report);}
  }
  return <>
    <Side>
      <div style={{display:'contents'}} onClick={handle} dangerouslySetInnerHTML={{__html:side(filter, unread, count, toggles)}}/>
      {rules.error && <button type="button" className="btn ghost sm" onClick={rules.reload}>{rules.error.message} · Retry</button>}
    </Side>
    <Strip section="notifications" meta={unread ? <Figure value={unread} one="unread" many="unread"/> : <span>All read</span>}>
      <button type="button" className="btn ghost sm" data-act="nb-read-all" disabled={!unread} onClick={readAll}><Icon name="check"/>Mark all read</button>
    </Strip>
    <div className="pg"><div className="pg-in nb-pg" ref={page}>
      {data && <p className="nb-digest"><span className="nb-digest__k">At a glance</span>{' '}
        {latest ? <><a href="#" data-act="nb-open" data-id={latest.id} onClick={e => { e.preventDefault(); void open(latest).catch(report); }}>{latest.title}</a>{' · '}</> : null}
        {plural(data.updates, 'update', 'updates')}. {count ? (count === 1 ? 'One thing needs' : count + ' things need') + ' your decision.' : ''}
      </p>}
      <div id="nb-body">
        {waitingDecisions && <AnimalLoader size="panel" label="Loading notifications…"/>}
        {filter !== 'updates' && <Problems/>}
        {filter !== 'updates' && !waitingDecisions && <section className="nb-sec" id="nb-need">
          <div className="pg-sec"><h2>Needs you</h2>{!!count && <span className="nb-count tnum">{count}</span>}
            <span className="t-meta">Nothing changes until you decide</span></div>
          {decisions.items.length ? <ol className="nb-queue">{decisions.items.map(n => <Decision key={n.id} n={n}
            expanded={n.id === openId} toggle={() => expand(openId === n.id ? undefined : n.id)} when={label(n,now)} highlighted={p.n === n.id}/>)}</ol> :
            decisions.data && <Clear/>}
          <Retry feed={decisions}/>
        </section>}
        {waitingUpdates && !waitingDecisions && <AnimalLoader size="panel" label="Loading notifications…"/>}
        {filter !== 'decisions' && !waitingUpdates && <section className="nb-sec">
          <div className="pg-sec"><h2>Updates</h2><span className="t-meta">{plural(data?.updates ?? 0, 'event', 'events')} · nothing to do</span></div>
          <Log items={updates.items} focus={p.n} now={now}/><Retry feed={updates}/>
        </section>}
      </div>
    </div></div>
  </>;
}
