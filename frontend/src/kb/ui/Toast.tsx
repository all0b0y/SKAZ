import { morphToast } from '../paper/morph.js';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { FocusEvent } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, m } from 'motion/react';
import { Icon } from './Icon';
import { EXIT, SPRING_SMALL } from './motion';
import { useMotionLevel } from './motionLevel';

export interface ToastData {
  /** A new id restarts the timer even with the same text. */
  id: number;
  text: string;
  /** 'done' = good news (check icon + the arrival shimmer); 'problem' = warning; none = a neutral note. */
  tone?: 'done' | 'problem';
  /** One action (Undo); it closes the toast. */
  action?: { label: string; run: () => void };
}

/** How long a toast lives (pointer and focus outside it). */
export const TOAST_SHOW_MS = 6000;
const COUNTDOWN_TICK_MS = 250;

/**
 * A short line about what just happened, at the bottom of the window, with at most one action
 * (Undo). It closes by itself; hovering or focusing it holds it, and the time it had left resumes.
 *
 * Toast fuse (stage 6, B4): a toast with an action shows the time left to act — a 2 px line that
 * runs down over the toast's life (full and calm: it is a status) or, at motion «off», a «· N s»
 * countdown in text. One source of truth: the timer below; the line pauses with it (`is-held`) and,
 * whenever it mounts (a new toast, or motion turned back on mid-toast), starts at the time already
 * gone (`animation-delay: -elapsed`), so the line and the timer never drift apart (FIX2 S-L1).
 */
export function Toast({ toast, onClose }: { toast: ToastData | null; onClose: () => void }) {
  const level = useMotionLevel();
  const toastBox = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (level === 'full' && toast) { morphToast(toastBox.current); }
  }, [level, toast?.id]);
  const onCloseRef = useRef(onClose);
  useLayoutEffect(() => { onCloseRef.current = onClose; }, [onClose]);
  const toastId = toast?.id ?? null;
  const timer = useRef<number | undefined>(undefined);
  /** Time left while held; while running, time left at `since`. */
  const left = useRef(TOAST_SHOW_MS);
  const since = useRef(0);
  const holds = useRef({ pointer: false, focus: false });
  const heldRef = useRef(false);
  const [clock, setClock] = useState({ id: toastId, held: false });
  if (clock.id !== toastId) { setClock({ id: toastId, held: false }); }
  const held = clock.held;
  const countdownRef = useRef<{ id: number | null; node: HTMLSpanElement } | null>(null);
  /** The toast the timer runs for (until its effect has run, a new toast has its whole life left). */
  const runningFor = useRef<number | null>(null);

  const run = useCallback(() => {
    window.clearTimeout(timer.current);
    since.current = Date.now();
    timer.current = window.setTimeout(() => onCloseRef.current(), Math.max(0, left.current));
  }, []);
  const remaining = useCallback(() => {
    if (runningFor.current !== toastId) { return TOAST_SHOW_MS; }
    return heldRef.current ? left.current : left.current - (Date.now() - since.current);
  }, [toastId]);
  const updateCountdown = useCallback(() => {
    if (countdownRef.current?.id === toastId) {
      countdownRef.current.node.textContent = `· ${Math.max(0, Math.ceil(remaining() / 1000))} s`;
    }
  }, [remaining, toastId]);
  const attachCountdown = useCallback((node: HTMLSpanElement | null) => {
    if (node) {
      countdownRef.current = { id: toastId, node };
      updateCountdown();
    } else if (countdownRef.current?.id === toastId) {
      countdownRef.current = null;
    }
  }, [toastId, updateCountdown]);
  const attachFuse = useCallback((node: HTMLElement | null) => {
    if (!node) { return; }
    const elapsed = Math.max(0, Math.min(TOAST_SHOW_MS, Math.round(TOAST_SHOW_MS - remaining())));
    // Set the delay once, as the line enters the DOM. Moving it on each render would jump the fuse.
    node.style.setProperty('--kb-toast-life', `${TOAST_SHOW_MS}ms`);
    node.style.animationDelay = `${-elapsed}ms`;
  }, [remaining]);
  const pause = () => {
    window.clearTimeout(timer.current);
    left.current -= Date.now() - since.current;
  };
  const sync = () => {
    const now = holds.current.pointer || holds.current.focus;
    if (now === heldRef.current) {
      return;
    }
    heldRef.current = now;
    setClock({ id: toastId, held: now });
    if (now) {
      pause();
    } else {
      run();
    }
    updateCountdown();
  };

  useLayoutEffect(() => {
    if (toastId === null) { return undefined; }
    left.current = TOAST_SHOW_MS;
    holds.current = { pointer: false, focus: false };
    heldRef.current = false;
    runningFor.current = toastId;
    run();
    return () => {
      // The exiting toast no longer owns a timer or holds the next toast's clock.
      runningFor.current = null;
      window.clearTimeout(timer.current);
    };
  }, [toastId, run]);

  const countdown = level === 'off' && Boolean(toast?.action);
  useEffect(() => {
    if (!countdown || held) {
      return undefined;
    }
    const iv = window.setInterval(updateCountdown, COUNTDOWN_TICK_MS);
    return () => window.clearInterval(iv);
  }, [countdown, held, updateCountdown]);

  /** The exiting toast (AnimatePresence keeps it while it fades) keeps its old handlers on the same
   *  refs: they must not hold the next toast's clock nor re-arm a timer (FIX2 C-L1). */
  const live = (id: number) => runningFor.current === id;
  const hold = (id: number, what: 'pointer' | 'focus', on: boolean) => {
    if (!live(id)) {
      return;
    }
    holds.current[what] = on;
    sync();
  };
  const onBlur = (id: number, event: FocusEvent<HTMLElement>) => {
    if (event.relatedTarget && Object.prototype.isPrototypeOf.call(Node.prototype, event.relatedTarget)
      && Node.prototype.contains.call(event.currentTarget, event.relatedTarget)) {
      return;
    }
    hold(id, 'focus', false);
  };

  return createPortal(
    <AnimatePresence>
      {toast && (
        <m.div ref={toastBox} key={toast.id} role="status" aria-live="polite"
          className={`toast kb-toast${level === 'full' && typeof Element.prototype.animate === 'function' ? ' t49' : ''}${toast.tone === 'problem' ? ' kb-toast--problem' : ''}${held ? ' is-held' : ''}`}
          data-testid="toast"
          onMouseEnter={() => hold(toast.id, 'pointer', true)}
          onMouseLeave={() => hold(toast.id, 'pointer', false)}
          onFocus={() => hold(toast.id, 'focus', true)} onBlur={(event) => onBlur(toast.id, event)}
          initial={level === 'off' ? false : { opacity: .92, y: 3 }}
          animate={{ opacity: 1, y: 0, transition: level === 'off' ? { duration: 0 } : SPRING_SMALL }}
          exit={{ opacity: 0, transition: level === 'off' ? { duration: 0 } : EXIT }}>
          {level === 'full' && <span className="t49-bg" aria-hidden="true"><i className="t49-a" />{toast.action && <i className="t49-b" />}</span>}
          <span className="kb-toast__text">{toast.text}</span>
          {/* Off: the time left in text; hidden from the live region so it is not read every second. */}
          {countdown && (
            <span ref={attachCountdown} className="kb-toast__countdown" aria-hidden="true" />
          )}
          {toast.action && (
            <button type="button" className="kb-toast__action" onClick={() => { const run = toast.action?.run; if (run) { onCloseRef.current(); run(); } }}>
              {toast.action.label}
            </button>
          )}
          <button type="button" className="kb-toast__close" aria-label="Dismiss" onClick={() => onCloseRef.current()}>
            <Icon name="close" size={12} />
          </button>
          {toast.action && !countdown && <i ref={attachFuse} className="kb-toast__fuse" aria-hidden="true" />}
        </m.div>
      )}
    </AnimatePresence>,
    document.body,
  );
}
