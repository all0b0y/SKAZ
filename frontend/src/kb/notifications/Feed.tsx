import { NumberTicker } from '../paper/NumberTicker';
import { useReducedMotion } from '../ui/motionLevel';
import { PaperIcon } from '../paper/Icon';
import { useEffect, useRef, useState } from 'react';
import { AnimatePresence, m } from 'motion/react';
import type { KbNotification } from '../../api/kb/types.gen';
import { Banner, Button, EmptyState, Icon, Spinner } from '../ui';
import { EXIT, SPRING_SMALL } from '../ui/motion';
import { dayLabel, groupBy, shortTime } from '../ui/time';
import { useLibrary, useNotifications, useServices } from '../state/context';
import { subjectRef } from '../state/document';
import { pendingDecisions } from '../state/notifications';
import { kindOf, quickAction } from './kinds';
import { NAVIGATION_ACTIONS, runNavigation } from './navigation';
import { Discrepancy, Excluded, LinkFailed } from './DecisionModal';
import { CorrectionReview } from './CorrectionReview';



/** Open what a notification is about: its decision window, or the subject on the right. */
export function useOpenNotification() {
  const { ui, chats, prefs } = useServices();
  return (n: KbNotification) => {
    if (n.requires_action && !n.resolved_at) { ui.getState().openDecision(n.id); return; }
    if (!n.subject) { return; }
    if (n.subject.type === 'chat') {
      prefs.getState().set({ section: 'chats' });
      chats.getState().open(n.subject.id);
      ui.getState().showCenter('chat');
      return;
    }
    const ref = subjectRef(n.subject);
    if (ref) { ui.getState().openDocument(ref); }
  };
}

function Details({ item }: { item: KbNotification }) {
  switch (item.kind) {
    case 'doubtful_corrections': return <CorrectionReview item={item} />;
    case 'discrepancy': return <Discrepancy notification={item} />;
    case 'link_failed': return <LinkFailed notification={item} />;
    case 'excluded_instruction': return <Excluded notification={item} />;
    default: return <p>{item.body}</p>;
  }
}

function Digest({ updates, decisions }: { updates: Array<KbNotification>; decisions: number }) {
  const [monday] = useState(() => {
    const start = new Date();
    start.setDate(start.getDate() - (start.getDay() + 6) % 7);
    return start.setHours(0, 0, 0, 0);
  });
  const recent = updates.filter((n) => Date.parse(n.created_at) >= monday);
  const open = useOpenNotification();
  const latest = recent.find((n) => n.subject && !n.resolved_at);
  const still = useReducedMotion();
  const words=(text:string, offset = 0)=>still?text:text.split(/(\s+)/).map((part,i)=>part.trim()?
    <span key={i} className="g50" style={{animationDelay:Math.min(1800,(offset+Math.floor(i/2))*45)+'ms'}}>{part}</span>:part);
  return <p className="nb-digest g50-on"><span className="nb-digest__k">{words("Since Monday")}</span> {words(recent.length === 1 ? '1 update.' : recent.length + ' updates.',2)}
    {latest && <> <button type="button" aria-label={'Latest update · ' + latest.title} onClick={() => open(latest)}>{words("Open latest update",4)}</button>.</>}
    {decisions > 0 && <> {words((decisions === 1 ? 'One thing needs' : decisions + ' things need')+' your decision.',latest ? 7 : 4)}</>}
  </p>;
}
export function NotificationsFeed() {
  const services = useServices();
  const { notifications, bridge } = services;
  const items = useNotifications((s) => s.items);
  const load = useNotifications((s) => s.load);
  const error = useNotifications((s) => s.error);
  const library = useLibrary((s) => s.library);
  const open = useOpenNotification();
  const filter = useNotifications((s) => s.filter);
  const setFilter = useNotifications((s) => s.setFilter);
  const still = useReducedMotion();
  const unread = useNotifications((s) => s.unread);
  const [rowError, setRowError] = useState<{ id: string; text: string } | null>(null);
  const [expanded, expand] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  // inbox.js gives the reader 2.4 s, then fades the unread dots over
  // 900 ms. Mark only a feed the user is actually looking at.
  const body = useRef<HTMLDivElement>(null);
  const logIds = JSON.stringify(items.filter(n => n.read_at === null && (!n.requires_action || n.resolved_at)).map(n => n.id));
  useEffect(() => {
    if (filter === 'decide' || library?.state !== 'ready' || !body.current) { return; }
    const rows = body.current.querySelectorAll<HTMLElement>('[data-unread-update]');
    if (!rows.length) { return; }
    const timers = new Map<Element, number>();
    const stop = (row: Element) => {
      window.clearTimeout(timers.get(row));
      timers.delete(row);
      row.classList.remove('is-fading');
    };
    const schedule = (row: Element) => {
      if (document.hidden || timers.has(row)) { return; }
      timers.set(row, window.setTimeout(() => {
        row.classList.add('is-fading');
        timers.set(row, window.setTimeout(() => {
          const id = row.getAttribute('data-unread-update');
          if (!id || document.hidden || !row.isConnected) { return; }
          void notifications.getState().readUpdate(id).then(result => {
            if (!result.ok) {
              stop(row);
              setRowError({ id, text: result.error });
            }
          });
        }, 900));
      }, 2400));
    };
    const observer = typeof IntersectionObserver === 'undefined' ? null : new IntersectionObserver(entries => {
      for (const { target, isIntersecting } of entries) {
        if (isIntersecting) { schedule(target); } else { stop(target); }
      }
    });
    const watch = () => {
      observer?.disconnect();
      rows.forEach(row => {
        stop(row);
        if (!document.hidden) {
          if (observer) { observer.observe(row); } else { schedule(row); }
        }
      });
    };
    watch();
    document.addEventListener('visibilitychange', watch);
    return () => {
      document.removeEventListener('visibilitychange', watch);
      observer?.disconnect();
      rows.forEach(stop);
    };
  }, [notifications, logIds, filter, library?.state]);

  if (library?.state !== 'ready') {
    return <EmptyState icon="bell" title="No notifications" compact field>Connect the library first.</EmptyState>;
  }
  if (load === 'error' && items.length === 0) {
    return (
      <div className="kb-side__pad">
        <Banner tone="error" title="Notifications couldn’t be read."
          actions={<Button size="sm" icon="retry" onClick={() => void notifications.getState().refresh()}>Try again</Button>}>
          {error}
        </Banner>
      </div>
    );
  }
  if (load !== 'ready' && items.length === 0) { return <div className="kb-side__wait"><Spinner label="Loading notifications" size="sm" /></div>; }

  const pending = pendingDecisions(items);
  const updates = items.filter((n) => !n.requires_action || n.resolved_at);
  const groups = [
    ...(filter !== 'updates' ? [{ label: 'Needs you', items: pending }] : []),
    ...(filter !== 'decide' ? groupBy(updates, (n) => dayLabel(n.created_at)) : []),
  ];

  const quick = async (n: KbNotification, action: string) => {
    setBusy(n.id);
    setRowError(null);
    const res = NAVIGATION_ACTIONS.has(action)
      ? await runNavigation(services, n, action)
      : await notifications.getState().resolve(n.id, action);
    setBusy(null);
    if (!res.ok) { setRowError({ id: n.id, text: res.error }); }
  };

  return (
    <div className="pg-in nb-pg">
      <header className="pg-head"><h1 className="pg-title">Notifications</h1>
        <div className="pg-meta"><span>{unread ? <><b><NumberTicker value={unread} duration={600} /></b> unread</> : 'All read'}</span></div>
        <div className="pg-actions"><button type="button" className="btn ghost sm" disabled={!unread} onClick={() => void notifications.getState().markRead()}><PaperIcon name="check"/>Mark all read</button></div>
      </header>
      {items.length > 0 && <Digest decisions={pending.length} updates={updates} />}
      <div className="nb-tabs"><div className="tabs" role="tablist" aria-label="Show">
        {(['all','decide','updates'] as const).map((id,i)=><button type="button" role="tab" key={id} aria-label={id === 'decide' && pending.length ? 'Decisions ' + pending.length : undefined} aria-selected={id===filter}
          tabIndex={id===filter?0:-1} onClick={()=>setFilter(id)} onKeyDown={e=>{
            const j=e.key==='ArrowRight'?(i+1)%3:e.key==='ArrowLeft'?(i+2)%3:e.key==='Home'?0:e.key==='End'?2:-1;
            if(j>=0){e.preventDefault();const el=e.currentTarget.parentElement?.querySelectorAll('button')[j];el?.focus();el?.click();}
          }}>{['All','Decisions','Updates'][i]}{i===1&&pending.length>0&&<span className="n">{pending.length}</span>}</button>)}
      </div></div>
      <div id="nb-body" ref={body}>
      {groups.map((g, i) => (
        <section key={g.label} aria-label={g.label} className={g.label === 'Needs you' ? 'nb-sec' : 'nb-sec nb-day'}>
          {g.label === 'Needs you' ? <>
            <header className="pg-sec"><h2>Needs you</h2>{pending.length > 0 && <b className="nb-count tnum">{pending.length}</b>}
              <span className="t-meta">Nothing changes until you decide</span></header>
            {!pending.length && <div className="nb-clear"><div className="nb-clear__art" data-perch="auto" data-size="13" data-cell="5"/>
              <div><b>Nothing needs you</b><p>SKAZ asks here when a source and the wiki disagree, a link moves, or a recording has doubtful words.</p></div></div>}
          </> : <>
            {i === (filter === 'all' ? 1 : 0) && <header className="pg-sec"><h2>Updates</h2>
              <span className="t-meta">{updates.length === 1 ? '1 event' : updates.length + ' events'} · nothing to do</span></header>}
            <h3>{g.label}</h3>
          </>}
          <ol className={g.label==='Needs you'?'nb-queue':'nb-log'}>
            <AnimatePresence initial={!still}>
              {g.items.map((n, position) => {
                const k = kindOf(n);
                const decide = n.requires_action && !n.resolved_at;
                const isOpen = decide && expanded === n.id;
                const qa = decide && !(isOpen && n.kind === 'doubtful_corrections') ? quickAction(n) : null;
                const resolvedLabel = n.resolved_at ? n.actions.find((a) => a.id === n.resolution)?.label ?? 'Decided' : null;
                const count = Array.isArray(n.payload.correction_ids) ? n.payload.correction_ids.length : 0;
                const tone = n.kind==='discrepancy'?'warn':k.tone==='r'?'danger':k.tone==='y'?'warn':'accent';
                return (
                  <m.li key={n.id} layout="position" className={(decide ? 'nb-q' : 'nb-log__r') + (n.read_at === null ? ' is-unread' : '')}
                    data-unread-update={!decide && n.read_at === null ? n.id : undefined}
                    data-open={!!isOpen} data-kind={n.kind} data-tone={resolvedLabel?'':tone}
                    initial={!still && decide && position < 6 ? { opacity: 0, y: -14 } : false}
                    animate={{ opacity: 1, y: 0, transition: decide
                      ? { duration: still ? 0 : .38, delay: still ? 0 : position * .09, ease: [.2,.8,.2,1] }
                      : SPRING_SMALL }}
                    exit={{ opacity: 0, transition: still ? { duration: 0 } : EXIT }}>
                    <i className={decide?'nb-q__dot':'nb-log__dot'} aria-hidden="true" />
                    <button type="button" className={decide?'nb-q__t':'nb-log__t'} onClick={() => decide ? expand(isOpen ? null : n.id) : open(n)}
                      aria-expanded={decide ? !!isOpen : undefined} aria-label={n.title} disabled={!decide && !n.subject}>
                      <b>{n.title}</b>{decide?<span>{n.body}</span>:<p>{n.body}</p>}
                      {resolvedLabel && <span className="nb-solved">{resolvedLabel}</span>}
                    </button>
                    <span className="nb-when">{shortTime(n.created_at)}</span>
                      {decide && (
                        <span className="nb-q__acts">
                          <button type="button" className={n.kind==='discrepancy'?'btn fill sm':'btn ghost sm'} aria-label={'Needs a decision: ' + n.title}
                            onClick={() => open(n)}>{n.kind==='discrepancy'?'See the fix':n.kind==='connections_found'?'See the link':k.open}</button>
                          {qa && (
                            <button type="button" className={n.kind==='discrepancy'?'btn ghost sm':'btn fill sm'} disabled={busy === n.id} onClick={() => void quick(n, qa.id)}>{qa.id==='accept_all'&&count?'Accept '+count:qa.label}</button>
                          )}
                        </span>
                      )}
                      {/* B20: a finished export opens its folder (main checks it was chosen for an export). */}
                      {n.kind === 'export_done' && bridge.showInFinder && typeof n.payload.path === 'string' && (
                        <span className="nb-q__acts">
                          <button type="button" className="btn ghost sm" onClick={() => {
                            void bridge.showInFinder?.({ kind: 'export', path: String(n.payload.path) }).catch(() => false).then((ok) => {
                              if (!ok) { setRowError({ id: n.id, text: 'Finder couldn’t open that folder. It may have been moved or deleted.' }); }
                            });
                          }}>Show in Finder</button>
                        </span>
                      )}
                      {!decide && n.subject && !n.resolved_at && (
                        <span className="nb-q__acts"><button type="button" className="btn ghost sm" onClick={() => open(n)}>{n.kind==='discrepancy'?'See the fix':n.kind==='connections_found'?'See the link':k.open}</button></span>
                      )}
                    {decide&&<div className="nb-q__fold"><div>{isOpen&&<div className="nb-q__more"><Details item={n} /></div>}</div></div>}
                      {rowError?.id === n.id && <span className="kb-inline-error kb-inline-error--flat" role="alert">{rowError.text}</span>}
                    <button type="button" className="nb-dismiss" aria-label={`Dismiss “${n.title}”`}
                      onClick={() => {
                        void notifications.getState().dismiss(n.id).then((r) => {
                          if (!r.ok) { setRowError({ id: n.id, text: r.error }); }
                        });
                      }}>
                      <Icon name="close" size={12} />
                    </button>
                  </m.li>
                );
              })}
            </AnimatePresence>
          </ol>
        </section>
      ))}
      </div>
      {!updates.length && filter !== 'decide' && <EmptyState icon="bell" title="No updates" compact field />}
    </div>
  );
}
