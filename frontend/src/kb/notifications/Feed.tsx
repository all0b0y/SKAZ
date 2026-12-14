import { useEffect, useState } from 'react';
import { AnimatePresence, m } from 'motion/react';
import type { KbNotification } from '../../api/kb/types.gen';
import { Banner, Button, EmptyState, Icon, Segmented, Spinner } from '../ui';
import { EXIT, SPRING_SMALL } from '../ui/motion';
import { dayLabel, groupBy, shortTime } from '../ui/time';
import { useLibrary, useNotifications, useServices } from '../state/context';
import { subjectRef } from '../state/document';
import { pendingDecisions } from '../state/notifications';
import { kindOf, quickAction } from './kinds';
import { NAVIGATION_ACTIONS, runNavigation } from './navigation';
import { Discrepancy, Excluded, LinkFailed } from './DecisionModal';
import { CorrectionReview } from './CorrectionReview';

type Filter = 'all' | 'decide' | 'updates';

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
  return <p className="kb-inbox__digest"><b>Since Monday</b> {recent.length === 1 ? '1 update' : recent.length + ' updates'}.
    {latest && <> <button type="button" aria-label={'Latest update · ' + latest.title} onClick={() => open(latest)}>Open latest update</button>.</>}
    {decisions > 0 && <> {decisions === 1 ? 'One thing needs' : decisions + ' things need'} your decision.</>}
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
  const unread = useNotifications((s) => s.unread);
  const [rowError, setRowError] = useState<{ id: string; text: string } | null>(null);
  const [expanded, expand] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  // Looking at the feed reads it: the bell counter goes to zero.
  useEffect(() => {
    const t = window.setTimeout(() => void notifications.getState().markRead(), 600);
    return () => window.clearTimeout(t);
  }, [notifications, items.length]);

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
    <div className="kb-side__scroll kb-feed">
      <h1>Notifications</h1>
      <div className="kb-inbox-summary"><span>{unread ? unread + ' unread' : 'All read'}</span>
        <Button size="sm" variant="quiet" icon="check" disabled={!unread} onClick={() => void notifications.getState().markRead()}>Mark all read</Button>
      </div>
      {filter === 'all' && items.length > 0 && <Digest decisions={pending.length} updates={updates} />}
      <div className="kb-feed__filter">
        <Segmented<Filter> label="Show" size="sm" value={filter} onChange={setFilter} options={[
          { value: 'all', label: 'All' },
          { value: 'decide', label: <>Decisions{pending.length > 0 && <b className="kb-count">{pending.length}</b>}</>, name: `Decide, ${pending.length}` },
          { value: 'updates', label: 'Updates' },
        ]} />
      </div>
      {groups.map((g, i) => (
        <section key={g.label} aria-label={g.label} className={g.label === 'Needs you' ? 'kb-inbox__decisions' : undefined}>
          {g.label === 'Needs you' ? <>
            <header><h2>Needs you</h2>{pending.length > 0 && <b className="kb-count">{pending.length}</b>}
              <span>Nothing changes until you decide</span></header>
            {!pending.length && <p className="kb-muted">Nothing needs you</p>}
          </> : <>
            {i === (filter === 'all' ? 1 : 0) && <header><h2>Updates</h2>
              <span>{updates.length === 1 ? '1 event' : updates.length + ' events'} · nothing to do</span></header>}
            <h3 className="kb-subhead"><span className="kb-subhead__text">{g.label}</span></h3>
          </>}
          <ul className="kb-feed__list">
            <AnimatePresence initial={false}>
              {g.items.map((n) => {
                const k = kindOf(n);
                const decide = n.requires_action && !n.resolved_at;
                const isOpen = decide && expanded === n.id;
                const qa = decide && !(isOpen && n.kind === 'doubtful_corrections') ? quickAction(n) : null;
                const resolvedLabel = n.resolved_at ? n.actions.find((a) => a.id === n.resolution)?.label ?? 'Decided' : null;
                return (
                  <m.li key={n.id} layout="position" className={`kb-note${n.resolved_at ? ' is-done' : ''}`} data-kind={n.kind}
                    initial={{ opacity: 0 }} animate={{ opacity: 1, transition: SPRING_SMALL }} exit={{ opacity: 0, transition: EXIT }}>
                    <span className={`kb-note__icon kb-tone--${k.tone}`} aria-hidden="true" />
                    <div className="kb-note__body">
                      <button type="button" className="kb-note__main" onClick={() => decide ? expand(isOpen ? null : n.id) : open(n)}
                        aria-expanded={decide ? isOpen : undefined} aria-label={n.title} disabled={!decide && !n.subject}>
                        <span className="kb-note__top">
                          <span className="kb-note__title">{n.title}</span>
                          <span className="kb-note__time">{shortTime(n.created_at)}</span>
                        </span>
                        {n.body && <span className="kb-note__text">{n.body}</span>}
                      </button>
                      {resolvedLabel && <span className="kb-note__done"><Icon name="check" size={12} />{resolvedLabel}</span>}
                      {decide && (
                        <span className="kb-note__actions">
                          <button type="button" className="kb-note__act is-quiet" aria-label={'Needs a decision: ' + n.title}
                            onClick={() => open(n)}>{k.open}</button>
                          {qa && (
                            <button type="button" className="kb-note__act" disabled={busy === n.id} onClick={() => void quick(n, qa.id)}>{qa.label}</button>
                          )}
                        </span>
                      )}
                      {/* B20: a finished export opens its folder (main checks it was chosen for an export). */}
                      {n.kind === 'export_done' && bridge.showInFinder && typeof n.payload.path === 'string' && (
                        <span className="kb-note__actions">
                          <button type="button" className="kb-note__act is-quiet" onClick={() => {
                            void bridge.showInFinder?.({ kind: 'export', path: String(n.payload.path) }).catch(() => false).then((ok) => {
                              if (!ok) { setRowError({ id: n.id, text: 'Finder couldn’t open that folder. It may have been moved or deleted.' }); }
                            });
                          }}>Show in Finder</button>
                        </span>
                      )}
                      {!decide && n.subject && !n.resolved_at && (
                        <span className="kb-note__actions"><button type="button" className="kb-note__act is-quiet" onClick={() => open(n)}>{k.open}</button></span>
                      )}
                      {isOpen && <div className="kb-inbox__details"><Details item={n} /></div>}
                      {rowError?.id === n.id && <span className="kb-inline-error kb-inline-error--flat" role="alert">{rowError.text}</span>}
                    </div>
                    <button type="button" className="kb-note__x" aria-label={`Dismiss “${n.title}”`}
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
          </ul>
        </section>
      ))}
      {!updates.length && filter !== 'decide' && <EmptyState icon="bell" title="No updates" compact field />}
    </div>
  );
}
