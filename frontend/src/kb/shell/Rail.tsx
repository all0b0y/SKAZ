import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode, RefObject } from 'react';
import { m } from 'motion/react';
import { Icon, useIconPlay } from '../ui';
import type { IconName } from '../ui';
import { SPRING_SMALL } from '../ui/motion';
import { useChats, useNotifications, usePrefs, useServices, useUi } from '../state/context';
import { isWaitingForUser } from '../api/permissions';
import type { Section } from '../state/prefs';
import { useProblems } from './problems';
import { useAgentUpdatesDot } from '../settings/AgentUpdates';

const ITEMS: ReadonlyArray<{ id: Section; label: string; icon: IconName }> = [
  { id: 'chats', label: 'Chats', icon: 'chats' },
  { id: 'materials', label: 'Materials', icon: 'materials' },
  { id: 'wiki', label: 'Wiki', icon: 'wiki' },
  { id: 'explore', label: 'Explore', icon: 'compass' },
  { id: 'study', label: 'Study', icon: 'deck' },
  { id: 'notifications', label: 'Notifications', icon: 'bell' },
];

/** First name after this much hover; then at once while moving along the rail (v43 B). */
export const LABEL_DELAY_MS = 300;
/** How long after a name hides the next one still comes at once. */
export const LABEL_WARM_MS = 600;

/** The bell moves at most once in this long, however fast notifications arrive. */
export const BELL_MIN_GAP_MS = 5000;

/**
 * Feedback counter for the bell (animated-icons spec): it goes up when the unread count INCREASES —
 * not for the count the first read brings, not when it falls (opening the list), and not within
 * {@link BELL_MIN_GAP_MS} of the last time it moved.
 */
export function useBellPlay(): number {
  const unread = useNotifications((s) => s.unread);
  const ready = useNotifications((s) => s.load === 'ready');
  const [play, replay] = useIconPlay();
  const before = useRef<number | null>(null); // null until the first read has arrived
  const movedAt = useRef<number | null>(null);
  useEffect(() => {
    if (!ready) { before.current = null; return; }
    const was = before.current;
    before.current = unread;
    if (was === null || unread <= was) {
      return;
    }
    const now = Date.now();
    if (movedAt.current !== null && now - movedAt.current < BELL_MIN_GAP_MS) {
      return;
    }
    movedAt.current = now;
    replay();
  }, [ready, unread, replay]);
  return play;
}

/**
 * Which rail item shows its name (v43 variant B, "slide-out pill"): one at a time. Hover waits
 * {@link LABEL_DELAY_MS} the first time; keyboard focus shows it at once; moving along the rail
 * (within {@link LABEL_WARM_MS} of the last name) shows the next one at once. Escape hides it.
 */
function useRailLabels() {
  const [shown, setShown] = useState<string | null>(null);
  const shownRef = useRef<string | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const warmUntil = useRef(0);
  const lastPointer = useRef(0);

  const set = useCallback((id: string | null) => {
    if (shownRef.current !== null && id === null) {
      warmUntil.current = Date.now() + LABEL_WARM_MS;
    }
    shownRef.current = id;
    setShown(id);
  }, []);
  const show = useCallback((id: string, immediate: boolean) => {
    window.clearTimeout(timer.current);
    if (immediate || shownRef.current !== null || Date.now() < warmUntil.current) {
      set(id);
      return;
    }
    timer.current = window.setTimeout(() => set(id), LABEL_DELAY_MS);
  }, [set]);
  const hide = useCallback((id: string) => {
    window.clearTimeout(timer.current);
    if (shownRef.current === id) {
      set(null);
    }
  }, [set]);

  /** Focus that no pointer press just caused came from the keyboard (Tab, a dialog closing). */
  const fromKeyboard = useCallback(() => Date.now() - lastPointer.current > 500, []);

  useEffect(() => {
    const onPointer = () => { lastPointer.current = Date.now(); };
    window.addEventListener('pointerdown', onPointer, true);
    window.addEventListener('mousedown', onPointer, true);
    return () => {
      window.removeEventListener('pointerdown', onPointer, true);
      window.removeEventListener('mousedown', onPointer, true);
      window.clearTimeout(timer.current);
    };
  }, []);
  useEffect(() => {
    if (shown === null) {
      return undefined;
    }
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') { set(null); } };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [shown, set]);
  return { shown, show, hide, fromKeyboard };
}

type Labels = ReturnType<typeof useRailLabels>;

interface RailButtonProps {
  id: string;
  label: string;
  /** Muted after the name: a keyboard shortcut, or what needs attention. */
  hint?: string;
  icon: IconName;
  /** Feedback counter for the icon (see `Icon`'s `play`). */
  iconPlay?: number;
  active?: boolean;
  open?: boolean;
  labels: Labels;
  ariaLabel: string;
  attrs?: Record<string, string | undefined>;
  onClick: () => void;
  children?: ReactNode;
}

/**
 * A rail button. Its name is its accessible name; on hover/focus its highlight slides out to the
 * right with the name beside the icon — one shape, decorative (aria-hidden: the button says it).
 */
function RailButton({ id, label, hint, icon, iconPlay, active = false, open = false, labels, ariaLabel, attrs, onClick, children }: RailButtonProps) {
  return (
    <button
      type="button"
      className={`kb-rail__item${active ? ' is-active' : ''}${open ? ' is-open' : ''}`}
      aria-label={ariaLabel}
      data-section={id}
      data-labelled={labels.shown === id ? '' : undefined}
      {...attrs}
      onClick={onClick}
      onMouseEnter={() => labels.show(id, false)}
      onMouseLeave={() => labels.hide(id)}
      onFocus={() => { if (labels.fromKeyboard()) { labels.show(id, true); } }}
      onBlur={() => labels.hide(id)}
    >
      <Icon name={icon} size={18} className="kb-rail__icon" play={iconPlay} />
      {labels.shown === id && (
        <span className="kb-rail__label" aria-hidden="true" data-testid="rail-label" data-overlay="">
          <Icon name={icon} size={18} />
          <span>{label}</span>
          {hint && <span className="kb-rail__hint">{hint}</span>}
        </span>
      )}
      {children}
    </button>
  );
}

/** Mark height (css px): the inner height of the active tile, centred on the active item. */
export const RAIL_MARK_H = 20;

/**
 * Where the sliding mark stands: centred on the active item (null = no active item). Measured on a
 * section change and whenever the items may have moved without one — density, text size or window
 * height change the list's box or the rail's (FIX1 R1), so both are observed.
 */
function useRailMarkY(nav: RefObject<HTMLElement | null>, activeId: string | null): number | null {
  const [y, setY] = useState<number | null>(null);
  useLayoutEffect(() => {
    const measure = () => {
      const item = activeId === null ? null
        : [...(nav.current?.querySelectorAll<HTMLElement>('.kb-rail__item[data-section]') ?? [])].find((el) => el.dataset.section === activeId);
      setY(item ? item.offsetTop + (item.offsetHeight - RAIL_MARK_H) / 2 : null);
    };
    measure();
    const el = nav.current;
    if (!el || activeId === null || typeof ResizeObserver === 'undefined') {
      return undefined;
    }
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    const list = el.querySelector('.kb-rail__list');
    if (list) {
      ro.observe(list);
    }
    return () => ro.disconnect();
  }, [nav, activeId]);
  return y;
}

/**
 * Icon rail (summary v39): narrow, icons only — names slide out on hover/focus (v43 B) and are the
 * accessible names; search ⌘K and settings at the bottom (the SKAZ wordmark of v44 A was removed:
 * the empty chat already shows SKAZ). Never moves: fixed width, fixed item
 * heights, nothing appears or disappears when sections or panels change. The graph lives in the
 * Wiki section (v39).
 */
export function Rail({ onSection, sideVisible }: { onSection?: () => void; sideVisible?: boolean } = {}) {
  const { prefs, library, ui } = useServices();
  const section = usePrefs((s) => s.section);
  const sideOpen = usePrefs((s) => s.sideOpen);
  const unread = useNotifications((s) => s.unread);
  const bellPlay = useBellPlay();
  const openSettings = useUi((s) => s.openSettings);
  const settingsOpen = useUi((s) => s.settingsOpen);
  const searchOpen = useUi((s) => s.searchOpen);
  const center = useUi((s) => s.center);
  const setSearchOpen = useUi((s) => s.setSearchOpen);
  const problems = useProblems();
  const firstProblem = problems[0];
  // U1: an agent update not seen yet — a dot only (no popup), and Settings opens on Accounts & keys.
  const agentUpdate = useAgentUpdatesDot();
  const labels = useRailLabels();
  const navRef = useRef<HTMLElement | null>(null);
  // Today's rule for the active item: the side panel is open on that section (the graph counts as Wiki).
  const activeId = (sideVisible ?? sideOpen) ? ITEMS.find((item) => section === item.id || (item.id === 'wiki' && section === 'graph'))?.id ?? null : null;
  const markY = useRailMarkY(navRef, activeId);
  // 0.3.1 P4: a chat other than the one in front of you waits for an answer — a dot, nothing pops up.
  const waiting = useChats((s) => {
    const shown = center === 'chat' && !s.allTabsClosed ? s.currentId : null;
    return s.list.some((c) => c.id !== shown && isWaitingForUser(c));
  });

  return (
    <nav className="kb-rail" data-pane="rail" aria-label="Sections" ref={navRef}>
      {activeId !== null && markY !== null && (
        // One mark that slides to the active section (decision 24 «Left menu»): no mark while the side panel is closed.
        <m.span className="kb-rail__mark" data-testid="rail-mark" data-section={activeId} data-y={markY} aria-hidden="true"
          initial={false} animate={{ y: markY }} transition={SPRING_SMALL} />
      )}
      <ul className="kb-rail__list">
        {ITEMS.map((item) => {
          const active = item.id === activeId;
          const badge = item.id === 'notifications' ? unread : 0;
          const waits = item.id === 'chats' && waiting;
          return (
            <li key={item.id}>
              <RailButton
                id={item.id} label={item.label} hint={badge > 0 ? `${badge} unread` : waits ? 'Waiting for you' : undefined} icon={item.icon} iconPlay={item.id === 'notifications' ? bellPlay : undefined} active={active} labels={labels}
                ariaLabel={badge > 0 ? `${item.label}, ${badge} unread` : waits ? `${item.label}, waiting for you` : item.label}
                attrs={{ 'aria-current': active ? 'page' : undefined }}
                onClick={() => {
                  prefs.getState().set({ section: item.id, sideOpen: true });
                  const view = ui.getState();
                  if (item.id === 'materials') {
                    const folder = library.getState().openFolderId;
                    if (folder) {
                      library.setState({ catalogFolder: folder });
                      void library.getState().openFolder(null);
                    }
                  }
                  if (item.id === 'materials' || item.id === 'wiki' || item.id === 'study') {
                    view.showCenter(item.id);
                    if (view.docExpanded) { view.toggleDocExpanded(); }
                  } else if (view.center === 'materials' || view.center === 'wiki' || view.center === 'study') {
                    view.showCenter('chat');
                    if (view.docExpanded) { view.toggleDocExpanded(); }
                  }
                  onSection?.();
                }}
              >
                {badge > 0 && <span className="kb-badge" aria-hidden="true">{badge > 99 ? '99+' : badge}</span>}
                {waits && <span className="kb-dot kb-dot--waiting" aria-hidden="true" data-testid="chats-waiting-dot" />}
              </RailButton>
            </li>
          );
        })}
      </ul>
      <div className="kb-rail__spacer" />
      <RailButton id="search" label="Search" hint="⌘K" icon="search" open={searchOpen} labels={labels} ariaLabel="Search"
        attrs={{ 'aria-keyshortcuts': 'Meta+K', 'aria-haspopup': 'dialog' }} onClick={() => setSearchOpen(true)} />
      <RailButton
        id="settings" label="Settings" hint={firstProblem?.short ?? '⌘,'} icon="settings" open={settingsOpen}
        labels={labels} ariaLabel={problems.length ? 'Settings, needs attention' : agentUpdate ? 'Settings, agent update available' : 'Settings'}
        attrs={{ 'aria-keyshortcuts': 'Meta+Comma', 'aria-haspopup': 'dialog' }}
        onClick={() => openSettings(firstProblem?.section ?? (agentUpdate ? 'conn' : undefined))}
      >
        {firstProblem && (
          <span className={`kb-dot kb-dot--${firstProblem.tone}`} aria-hidden="true" data-testid="settings-dot" />
        )}
        {problems.length === 0 && agentUpdate && (
          <span className="kb-dot kb-dot--update" aria-hidden="true" data-testid="settings-update-dot" />
        )}
      </RailButton>
    </nav>
  );
}
