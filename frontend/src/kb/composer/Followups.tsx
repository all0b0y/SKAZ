import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { m } from 'motion/react';
import type { Followup } from '../state/composer';
import { Menu } from '../ui/Popover';
import { SPRING_SMALL } from '../ui/motion';
import { useMotionLevel, useStillIndicators } from '../ui/motionLevel';

interface Props {
  rows: ReadonlyArray<Followup>;
  answering: boolean;
  stopping: boolean;
  holdClarification: boolean;
  empty: boolean;
  canSend: boolean;
  busy: boolean;
  pendingRow?: string;
  nudge: number;
  onSend: (row: Followup, sent: () => void) => void;
  onEdit: (row: Followup) => void;
  onRemove: (row: Followup) => void;
}

export function Followups({ rows, answering, stopping, holdClarification, empty, canSend, busy, pendingRow, nudge, onSend, onEdit, onRemove }: Props) {
  const track = useRef<HTMLUListElement>(null);
  const departing = useRef<Animation | null>(null);
  const anchor = useRef<HTMLButtonElement | null>(null);
  const [chosen, setChosen] = useState<string | null>(null);
  const [pointer, setPointer] = useState(false);
  const [dismissedNudge, setDismissedNudge] = useState(nudge);
  const level = useMotionLevel();
  const still = useStillIndicators();
  const pointerInput = useRef(false);
  useEffect(() => {
    const keyboard = () => { pointerInput.current = false; setPointer(false); departing.current?.cancel(); };
    document.addEventListener('keydown', keyboard, true);
    return () => document.removeEventListener('keydown', keyboard, true);
  }, []);
  useLayoutEffect(() => () => departing.current?.cancel(), [level, still]);
  useLayoutEffect(() => {
    const el = track.current;
    if (!el) { return; }
    const measure = () => { el.toggleAttribute('data-overflow', el.scrollLeft + el.clientWidth + 1 < el.scrollWidth); };
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    observer?.observe(el);
    el.addEventListener('scroll', measure);
    return () => { observer?.disconnect(); el.removeEventListener('scroll', measure); };
  }, [rows]);

  const selected = rows.find(row => row.id === chosen);
  const waiting = answering || stopping;
  const nudged = !holdClarification && waiting && nudge > 0 && nudge !== dismissedNudge;
  useEffect(() => {
    if (!nudged) { return; }
    const timer = window.setTimeout(() => setDismissedNudge(nudge), 1800);
    return () => window.clearTimeout(timer);
  }, [nudged, nudge]);
  const status = nudged ? stopping ? 'Enter sends after Stop finishes' : 'Enter sends after Stop · the answer isn’t interrupted'
    : stopping ? 'Waiting for Stop to finish' : answering ? 'Queued after this answer'
    : !canSend ? 'Not sent' : empty ? 'Not sent · Enter sends 1' : 'Not sent · ready to send';
  const instant = still || !pointer;
  const spatial = !instant && level === 'full';
  const animateDeparture = (button: HTMLButtonElement | null, send: boolean) => {
    if (!button?.isConnected || !button.animate || still || !pointerInput.current) { return; }
    const box = button.getBoundingClientRect();
    const ghost = button.ownerDocument.createElement('span');
    ghost.className = button.className;
    ghost.toggleAttribute('data-next', button.hasAttribute('data-next'));
    ghost.append(...Array.from(button.childNodes, node => node.cloneNode(true)));
    departing.current?.cancel();
    ghost.inert = true;
    ghost.tabIndex = -1;
    ghost.setAttribute('aria-hidden', 'true');
    ghost.classList.add('kb-followups__flight');
    Object.assign(ghost.style, { left: box.left + 'px', top: box.top + 'px', width: box.width + 'px' });
    document.body.append(ghost);
    const animated = ghost.animate(level === 'full' && send
      ? [{ opacity: 1, transform: 'none' }, { opacity: 0, transform: 'translateY(-28px) scale(.98)' }]
      : [{ opacity: 1 }, { opacity: 0 }],
    { duration: level === 'full' && send ? 240 : 160, easing: 'cubic-bezier(.23,1,.32,1)', fill: 'forwards' });
    departing.current = animated;
    const finish = () => {
      ghost.remove();
      if (departing.current === animated) { departing.current = null; }
    };
    animated.onfinish = finish;
    animated.oncancel = finish;
  };
  const sendLabel = waiting ? 'Send — after Stop' : 'Send now';
  return (
    <section className="kb-followups" aria-label="Chat follow-ups" hidden={!rows.length && !holdClarification}
      onPointerDownCapture={() => { pointerInput.current = true; setPointer(true); }}>
      <ul hidden={!rows.length} ref={track} className="kb-followups__chips" aria-label="Queued messages">
          {rows.map((row, i) => <m.li key={row.id} layout={spatial ? 'position' : false}
            initial={instant ? false : { opacity: 0, scale: spatial ? .9 : 1 }}
            animate={{ opacity: 1, scale: 1 }}
            transition={instant ? { duration: 0 } : spatial ? SPRING_SMALL : { duration: .16 }}>
            <button type="button" className="kb-followups__chip" aria-label={`Queued ${i + 1} of ${rows.length}: ${row.text}`}
              aria-haspopup="menu" aria-expanded={chosen === row.id}
              data-next={!i && canSend && empty || undefined} data-nudge={!i && nudged && still || undefined}
              onClick={event => {
                anchor.current = event.currentTarget;
                pointerInput.current = event.detail > 0;
                setPointer(pointerInput.current);
                setChosen(row.id);
              }}>
              {!i && nudged && !still && <i key={nudge} className="kb-followups__flash" aria-hidden="true" />}
              <b aria-hidden="true">{i + 1}</b><span>{row.text}</span>
              {waiting && <i className="kb-followups__wait" aria-hidden="true" />}
            </button>
          </m.li>)}
      </ul>
      <span className="kb-followups__status" aria-live="polite">{status}</span>
      <Menu open={!!selected} anchorRef={anchor} label="Queued message" placement="top-start" width={320}
        className="kb-followups__menu" selectMotion={instant ? 'instant' : 'pointer'} onClose={() => setChosen(null)}
        items={selected ? [
          { id: 'text', label: selected.text, note: selected.kind, disabled: true, onSelect: () => {} },
          { id: 'send', label: sendLabel, icon: 'send', disabled: !canSend, onSelect: () => { const chip = anchor.current; onSend(selected, () => animateDeparture(chip, true)); } },
          { id: 'edit', label: 'Edit in the field', icon: 'pencil', disabled: busy || selected.id === pendingRow, onSelect: () => onEdit(selected) },
          { id: 'remove', label: 'Remove', icon: 'close', danger: true, disabled: busy || selected.id === pendingRow, onSelect: () => { animateDeparture(anchor.current, false); onRemove(selected); } },
        ] : []} />
    </section>
  );
}
