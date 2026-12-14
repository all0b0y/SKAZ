import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useIconPlay } from '../ui';
import { PaperIcon } from '../paper/Icon';
import { direction, transition } from '../paper/transition';
import { useChats, useNotifications, usePrefs, useServices, useUi } from '../state/context';
import { isWaitingForUser } from '../api/permissions';
import { useProblems } from './problems';
import { useAgentUpdatesDot } from '../settings/AgentUpdates';

const ITEMS = [
  { id: 'chats', label: 'Chats', icon: 'message-circle' },
  { id: 'materials', label: 'Materials', icon: 'library' },
  { id: 'wiki', label: 'Wiki', icon: 'book-open' },
  { id: 'explore', label: 'Explore', icon: 'compass' },
  { id: 'study', label: 'Study', icon: 'layers' },
  { id: 'notifications', label: 'Notifications', icon: 'bell' },
  { id: 'settings', label: 'Settings', icon: 'settings' },
] as const;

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

export function Rail({ onSection }: { onSection?: () => void } = {}) {
  const { prefs, library, ui } = useServices();
  const section = usePrefs((s) => s.section);
  const unread = useNotifications((s) => s.unread);
  const settingsOpen = useUi((s) => s.settingsOpen);
  const center = useUi((s) => s.center);
  const firstProblem = useProblems()[0];
  const agentUpdate = useAgentUpdatesDot();
  const labels = useRailLabels();
  const navRef = useRef<HTMLElement>(null);
  const active = settingsOpen ? 'settings' : section === 'graph' ? 'wiki' : section;
  const waiting = useChats((s) => {
    const shown = center === 'chat' && !s.allTabsClosed ? s.currentId : null;
    return s.list.some((c) => c.id !== shown && isWaitingForUser(c));
  });
  useLayoutEffect(() => {
    const rail = navRef.current!;
    const move = () => {
      const cur = rail.querySelector<HTMLElement>('[aria-current=page]');
      const mark = rail.querySelector<HTMLElement>('.kb-rail__mark')!;
      if (cur) { mark.style.top = `${cur.offsetTop}px`; }
      mark.style.opacity = cur ? '1' : '0';
    };
    move();
    if (typeof ResizeObserver === 'undefined') { return; }
    const observer = new ResizeObserver(move);
    observer.observe(rail);
    return () => observer.disconnect();
  }, [active]);

  function go(item: typeof ITEMS[number]) {
    void transition(() => {
      if (item.id === 'settings') {
        ui.getState().openSettings(firstProblem?.section ?? (agentUpdate ? 'conn' : undefined));
        return;
      }
      if (settingsOpen) { ui.getState().closeSettings(); }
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
    }, direction(active, item.id));
  }
  return (
    <nav className="kb-rail" data-pane="rail" aria-label="Sections" ref={navRef}>
      {ITEMS.map((item) => {
        const { id, label, icon } = item;
        const count = id === 'notifications' ? unread : 0;
        const hint = count ? `${count} new` : id === 'settings' ? '⌘,' : '';
        return <Fragment key={id}>
          {id === 'settings' && <span className="kb-rail__sp" />}
          <button className="kb-rail__item" data-rail={id} aria-label={count ? `${label}, ${count} unread` : label}
            aria-current={id === active ? 'page' : undefined} data-labelled={labels.shown === id ? '' : undefined}
            onPointerEnter={(e) => { if (e.pointerType !== 'touch') { labels.show(id, false); } }}
            onPointerLeave={() => labels.hide(id)} onBlur={() => labels.hide(id)}
            onFocus={() => { if (labels.fromKeyboard()) { labels.show(id, true); } }} onClick={() => go(item)}>
            <PaperIcon name={icon} />
            <span className="kb-rail__label"><PaperIcon name={icon} />{label}{hint && <span className="kb-rail__hint">{hint}</span>}</span>
            {count > 0 && <span className="kb-badge">{count}</span>}
            {((id === 'chats' && waiting) || (id === 'settings' && (firstProblem || agentUpdate))) && <span className="kb-wait" />}
          </button>
        </Fragment>;
      })}
      <span className="kb-rail__mark" aria-hidden="true" />
    </nav>
  );
}
