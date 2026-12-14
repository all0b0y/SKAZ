import { reviewed } from './reviews';
import { useLayoutEffect, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import { useReducedMotion } from 'motion/react';
import { Button, Icon } from '../ui';
import { SourceMarks } from '../cite/SourceMarks';
import { GRADE_LABEL, GRADES, NOT_FROM_MATERIALS, PRACTICE, isAgentBasis, studyApi } from './api';
import type { KbStudyCard, KbStudyPart, StudyGrade } from './api';
import { useServices } from '../state/context';
import type { StudyActions } from './useStudy';
import { UnclearMark, useOpenChatWith } from './Unclear';

const GROUP_LABEL: Record<KbStudyCard['group'], string> = { new: 'New', learning: 'Learning', known: 'Known', hard: 'Hard' };

export function GroupChip({ group }: { group: KbStudyCard['group'] }) {
  return <span className={`kb-st-chip kb-st-chip--${group}`}><i aria-hidden="true" />{GROUP_LABEL[group]}</span>;
}

/** Up to four edges show below the top card (p3d-v2 «Deck»); the fifth waits out of sight. */
const DEPTH = 4;
/** A card dragged further than this goes back under the pile (a skip). */
const THROW_PX = 120;
const pose = (d: number) => `translateY(${d * 13}px) scale(${1 - d * 0.035})`;

type Pile = NonNullable<KbStudyPart['pile']>;
function isElement(target: EventTarget): target is Element {
  return Object.prototype.isPrototypeOf.call(Element.prototype, target);
}

type PassAction = 'know' | 'skip' | 'back' | 'restart';

/** The pass as the block has it: the backend's, or (a block from before P3-d) the cards from its position on. */
export function pileOf(part: KbStudyPart): Pile {
  return part.pile ?? { queue: part.cards.slice(part.position).map((c) => c.id), known: 0, again: 0, can_back: false };
}

/** What the pass looks like right after `action` (the request's answer confirms it). */
function next(pile: Pile, action: PassAction, cardId: string | null, all: Array<string>): Pile {
  if (action === 'restart') { return { queue: all, known: 0, again: 0, can_back: false }; }
  if (action === 'back') { return pile; } // the backend knows which card was skipped last
  const rest = pile.queue.filter((id) => id !== cardId);
  if (action === 'know') { return { ...pile, queue: rest, known: pile.known + 1 }; }
  if (cardId === null) { return pile; }
  return { ...pile, queue: [...rest, cardId], can_back: true };
}

/**
 * The card pile (P3-d, p3d-v2: Deck · Riffle in · Accent ink; decisions 13–15). The top card flips
 * (click or Space); «I know this» (K / Enter) = Good and it leaves the pile; → or dragging it away =
 * Again, once per pass, and it riffles back in under the pile to come back this pass; ← brings back
 * the last one skipped. «N left» counts the pile; the pass ends when it is empty. Practice modes still
 * write only Again (the backend). Reduced motion: nothing flies, the pile changes at once.
 */
export function CardStack({ part, actions, onError, registerKeys }: {
  part: KbStudyPart; actions: StudyActions; onError: (e: string | null) => void;
  /** The block's key handler slot: keys reach the focused block, not this inner element. */
  registerKeys: (handler: (event: React.KeyboardEvent) => void) => () => void;
}) {
  const { client, library } = useServices();
  const openWith = useOpenChatWith();
  const stage = useRef<HTMLDivElement>(null);
  const focus = () => stage.current?.closest<HTMLElement>('[data-block-id]')?.focus({ preventScroll: true });
  const reduced = useReducedMotion() ?? false;
  const pile = pileOf(part);
  const byId = new Map(part.cards.map((c) => [c.id, c]));
  const queue = pile.queue.filter((id) => byId.has(id));
  const first = queue[0];
  const top = first ? byId.get(first) ?? null : null;
  const back = part.side === 'answer';
  const words = top?.answer.trim().split(/\s+/u) ?? [];
  const [revealed, setRevealed] = useState({ card: first, count: 0 });
  if (revealed.card !== first) { setRevealed({ card: first, count: 0 }); }
  const hint = revealed.count;
  const [busy, setBusy] = useState(false);
  /** The card that just left the pile («I know this»): drawn until its drop ends. */
  const [leaving, setLeaving] = useState<KbStudyCard | null>(null);
  const els = useRef(new Map<string, HTMLDivElement>());
  /** A motion to play once the pile has its new order (skip: that card; back: the new top). */
  const pending = useRef<{ id: string | null; kind: 'skip' | 'back'; from: string; dir: number } | null>(null);

  const act = async (call: () => Promise<KbStudyPart>) => {
    if (busy) { return false; }
    setBusy(true);
    onError(null);
    const res = await actions.run(call);
    setBusy(false);
    if (!res.ok) { onError(res.error); }
    return res.ok;
  };
  const step = (action: PassAction, cardId: string | null) => {
    if (busy) { return; }
    actions.optimistic({ ...part, side: 'question', pile: next(pile, action, cardId, part.cards.map((c) => c.id)) });
    void act(() => studyApi.pass(client, part.id, action, cardId));
  };
  const grade = (value: StudyGrade, from = {x:0,y:0}) => {
    if (!back || !top || busy) { return; }
    focus();
    const c=els.current.get(top.id);
    if(c && !reduced && c.animate) {
      const [dx,dy]=({again:[-1,0],hard:[-.6,.6],good:[1,0],easy:[0,-1]} as const)[value];
      c.animate([{ transform:`translate(${from.x}px, ${from.y}px) rotate(${from.x*.06}deg) rotateY(180deg)`,opacity:1 },
        {transform:`translate(${dx*620}px, ${dy*420+30}px) rotate(${dx*16}deg) rotateY(180deg)`,opacity:0}],
        {duration:380,easing:'cubic-bezier(.4,0,.8,.4)'});
    }
    const root = library.getState().library?.root;
    void act(() => studyApi.grade(client, part.id, top.id, value)).then(ok=>{
      if(ok && root){ reviewed(root, value!=='again'); }
    });
  };
  const revealWord = () => {
    if (!back && !busy) { setRevealed((prev) => ({ card: first, count: Math.min(prev.count + 1, words.length) })); }
  };
  const flip = () => {
    if (!top || busy) { return; }
    focus();
    const side = back ? 'question' : 'answer';
    actions.optimistic({ ...part, side });
    void act(() => studyApi.move(client, part.id, { side }));
  };
  const skip = (from = 'none', dir = 1) => {
    if (!top || busy) { return; }
    pending.current = { id: top.id, kind: 'skip', from, dir };
    step('skip', top.id);
  };
  const know = () => {
    if (!top || busy) { return; }
    setLeaving(top);
    step('know', top.id);
  };
  const bringBack = () => {
    if (!pile.can_back || busy) { return; }
    pending.current = { id: null, kind: 'back', from: 'none', dir: -1 };
    void act(() => studyApi.pass(client, part.id, 'back', null));
  };

  // Riffle in (skip) / back on top (←), once the pile has its new order. Reduced motion and jsdom: none.
  useLayoutEffect(() => {
    const motion = pending.current;
    if (!motion) { return; }
    const id = motion.kind === 'back' ? queue[0] ?? null : motion.id;
    if (motion.kind === 'back' && (busy || !id)) { return; } // wait for the answer that says which card
    pending.current = null;
    if (!id) { return; }
    const el = els.current.get(id);
    if (!el || reduced || typeof el.animate !== 'function') { return; }
    if (motion.kind === 'skip') {
      const end = pose(Math.min(queue.indexOf(id), DEPTH - 1));
      const dir = motion.dir;
      el.animate([
        { transform: motion.from === 'none' ? pose(0) : motion.from, zIndex: 70 },
        { transform: `translate(${dir * 330}px, 40px) rotate(${dir * 10}deg) scale(.94)`, zIndex: 70, offset: 0.4 },
        { transform: `translate(${dir * 30}px, 150px) rotate(${dir * 2}deg) scale(.9)`, zIndex: 1, offset: 0.7 },
        { transform: end, zIndex: 1 },
      ], { duration: 760, easing: 'cubic-bezier(.3,.7,.2,1)' });
      // The pile fans out for a moment as the card is shuffled in at the bottom.
      queue.slice(0, DEPTH).forEach((other, d) => {
        const pe = els.current.get(other);
        if (!pe || pe === el) { return; }
        const r = (d % 2 ? -1 : 1) * (3 + d * 1.5);
        pe.animate([{ transform: pose(d) }, { transform: `${pose(d)} rotate(${r}deg) translateX(${r * 2}px)` }, { transform: pose(d) }],
          { duration: 380, delay: 300, easing: 'ease-in-out' });
      });
    } else {
      el.animate([
        { transform: pose(DEPTH - 1), zIndex: 1 },
        { transform: 'translate(-430px, 10px) rotate(-12deg)', zIndex: 60, offset: 0.45 },
        { transform: pose(0), zIndex: 60 },
      ], { duration: 640, easing: 'cubic-bezier(.3,.7,.25,1)' });
    }
  });

  // Keys act on the focused block only (the composer and other fields keep theirs).
  useLayoutEffect(() => registerKeys((event) => {
    const target = event.target;
    if (!isElement(target)) { return; }
    if (target.closest('input, textarea, [contenteditable="true"], [role="dialog"]')) { return; }
    if (event.metaKey || event.ctrlKey || event.altKey) { return; }
    if (target.closest('button') && (event.key === ' ' || event.key === 'Enter')) { return; } // the button's own
    if (event.key === ' ' || event.code === 'Space') { event.preventDefault(); flip(); }
    else if (!back && event.key.toLowerCase() === 'h') { event.preventDefault(); revealWord(); }
    else if (back && /^[1-4]$/u.test(event.key)) {
      event.preventDefault();
      const value = GRADES[Number(event.key) - 1];
      if (value) { grade(value); }
    }
    else if (event.key === 'ArrowRight') { event.preventDefault(); skip(); }
    else if (event.key === 'ArrowLeft') { event.preventDefault(); bringBack(); }
    else if (event.key === 'k' || event.key === 'K' || event.key === 'Enter') { event.preventDefault(); know(); }
  }));

  // Dragging the top card: a press without moving flips it; far enough sideways, it goes under the pile.
  const drag = useRef<{ x: number; y: number; dx: number; dy: number; el: HTMLDivElement } | null>(null);
  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || busy || (isElement(e.target) && e.target.closest('button, a, .kb-cns, [role="dialog"]'))) { return; }
    drag.current = { x: e.clientX, y: e.clientY, dx: 0, dy: 0, el: e.currentTarget };
    e.currentTarget.setPointerCapture?.(e.pointerId);
    e.currentTarget.classList.add('is-drag');
  };
  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d) { return; }
    d.dx = e.clientX - d.x;
    d.dy = e.clientY - d.y;
    if(Math.hypot(d.dx,d.dy)<=6){return;}
    const g = !back?'':d.dy < -90 && Math.abs(d.dx)<120?'easy':d.dx < -90?'again':d.dx>90?'good':'';
    d.el.dataset.would=g;
    if(!reduced){
      d.el.style.transition='none';
      d.el.style.transform = `translate(${d.dx}px, ${d.dy}px) rotate(${d.dx*.06}deg)${back?' rotateY(180deg)':''}`;
      d.el.querySelectorAll<HTMLElement>('.s50c__stamp').forEach(el=>{
        el.style.opacity=String(el.dataset.g===g?Math.min(1,(Math.max(Math.abs(d.dx),-d.dy)-60)/80):0);
      });
    }
  };
  const onPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    drag.current = null;
    if (!d) { return; }
    d.el.classList.remove('is-drag');
    const from = d.el.style.transform || 'none';
    d.el.style.transition='';
    d.el.style.transform='';
    const g=d.el.dataset.would;
    delete d.el.dataset.would;
    d.el.querySelectorAll<HTMLElement>('.s50c__stamp').forEach(el=>el.style.opacity='0');
    if(event.type==='pointercancel'){return;}
    if(g==='easy'||g==='good'||g==='again'){grade(g,{x:d.dx,y:d.dy});return;}
    if (Math.abs(d.dx) < 6 && Math.abs(d.dy) < 6) { flip(); return; }
    if (Math.abs(d.dx) > THROW_PX) { skip(from, Math.sign(d.dx)); }
  };

  if (part.cards.length === 0) {
    return (
      <div className="kb-st-stage">
        <p className="kb-st-empty">
          {part.held_back > 0
            ? `Nothing to review now: ${part.held_back} new ${part.held_back === 1 ? 'card waits' : 'cards wait'} for another day (today’s limit for their folder).`
            : 'Nothing to review in this mode now.'}
        </p>
      </div>
    );
  }

  return (
    <div className="kb-st-stage" ref={stage}>
      {PRACTICE.has(part.mode) && (
        <p className="kb-st-note">Practice: doesn’t change your schedule — only a skipped card comes back sooner.</p>
      )}
      <div className="s50r__deck">
        {!top && <DonePile part={part} pile={pile} onAgain={() => step('restart', null)} busy={busy} />}
        {queue.slice(0, DEPTH + 1).map((id, d) => {
          const card = byId.get(id);
          if (!card) { return null; }
          const isTop = d === 0;
          return (
            <div key={id} ref={(el) => { if (el) { els.current.set(id, el); } else { els.current.delete(id); } }}
              className={isTop ? 's50c s50c--top'+(back?' is-flipped':'') : 's50c s50c--back'} data-depth={d}
              style={{ zIndex: 50 - d, visibility: d>2?"hidden":"visible" }}
              aria-hidden={!isTop || undefined}
              {...(isTop ? { onPointerDown, onPointerMove, onPointerUp, onPointerCancel: onPointerUp } : {})}>
              {isTop?<CardFaces card={card} hint={isTop && hint > 0 ? words.slice(0, hint).join(' ') + (hint < words.length ? '…' : '') : ''}
                back={isTop && back} live={isTop} busy={busy}
                onUnclear={() => void act(() => studyApi.mark(client, part.id, [card.id], card.unclear ? 'clear' : 'unclear'))} />:<div className='s50c__face'/>}
            </div>
          );
        })}
        {leaving && <LeavingCard card={leaving} reduced={reduced} onDone={() => setLeaving(null)} />}
      </div>
      {top && (
        <>
          <div className="s50r__under">
          {back ? (
            <div role="group" aria-label="How well did you remember?" className="rvw-grades s50r__grades">
              {GRADES.map((value, i) => (
                <button type="button" key={value} className="rvw-g" data-g={value} disabled={busy} aria-keyshortcuts={String(i + 1)}
                  onClick={() => grade(value)}>
                  <span className="rvw-g__l">{GRADE_LABEL[value]}</span>
                  {top.intervals[value] && <small className="rvw-g__t">{top.intervals[value]}</small>}
                  <kbd aria-hidden="true">{i + 1}</kbd>
                </button>
              ))}
            </div>
          ) : (
            <div className="s50r__pre">
              <Button variant="fill" aria-keyshortcuts="Space" onClick={flip} disabled={busy}>Show answer<kbd aria-hidden="true">Space</kbd></Button>
              <Button variant="quiet" aria-keyshortcuts="H" onClick={revealWord} disabled={busy || hint >= words.length}>Hint<kbd aria-hidden="true">H</kbd></Button>
            </div>
          )}
          <button type="button" className="rvw-ask" onClick={() => openWith(part.chat_id, [
            ...(part.save.page_id ? [{ kind: 'mention' as const, ref: { type: 'page' as const, id: part.save.page_id, title: part.title } }] : []),
            { kind: 'text', text: ` Explain this card: ${top.question}\n${top.answer}` },
          ])}>Unclear? Ask about this card</button></div>
          <div className="kb-st-pnav">
            <button type="button" className="kb-st-ib" aria-label="Bring back the last card (←)" title="Bring back the last card (←)"
              aria-keyshortcuts="ArrowLeft" disabled={!pile.can_back || busy} onClick={bringBack}>
              <Icon name="undo" size={16} />
            </button>
            <span className="kb-st-spacer" />
            {/* Decision 15: no «Not yet» words — an arrow with its tooltip. */}
            <button type="button" className="kb-st-ib" aria-label="Skip — back to the pile (→)" title="Skip — back to the pile (→)"
              aria-keyshortcuts="ArrowRight" disabled={busy} onClick={() => skip()}>
              <Icon name="chevronRight" size={16} />
            </button>
            <button type="button" className="kb-st-knowit" aria-keyshortcuts="K Enter" disabled={busy} onClick={know}>
              <Icon name="check" size={14} />I know this <span className="kb-kbd" aria-hidden="true">K</span>
            </button>
          </div>
          <p className="kb-st-tip">
            {back ? 'Drag left for Again, right for Good, up for Easy · → to skip'
              : <>Click or <b>Space</b> to flip · drag the card away to come back to it later</>}
          </p>
        </>
      )}
    </div>
  );
}

function CardFaces({ card, hint, back, live, busy, onUnclear }: {
  hint: string;
  card: KbStudyCard; back: boolean; live: boolean; busy: boolean; onUnclear: () => void;
}) {
  const turned = back;
  const agentBasis = isAgentBasis(card);
  return (
    <div className="s50c__in">
      <section className="s50c__face s50c__front" aria-hidden={turned || !live} aria-label={live ? 'Question' : undefined}>
        <div className="kb-st-pf__top">
          <UnclearMark on={!!card.unclear} what="card" disabled={busy} onToggle={onUnclear} tabIndex={live && !turned ? 0 : -1} />
        </div>
        <h2>{card.question}</h2>
        {hint && <p className="s50c__hint" aria-live="polite">{hint}</p>}
        {agentBasis && <p className="kb-st-basis" data-basis="agent">{NOT_FROM_MATERIALS}</p>}
        <span className="s50c__tap">Space to turn · H for a hint</span>
      </section>
      <section className="s50c__face s50c__backf" aria-hidden={!turned || !live} aria-label={live ? 'Answer' : undefined}>
        <div className="kb-st-pf__top">
          <span className="kb-st-pf__lab">Answer</span>
          <UnclearMark on={!!card.unclear} what="card" disabled={busy} onToggle={onUnclear} tabIndex={live && turned ? 0 : -1} />
        </div>
        <p className="s50c__a">{card.answer}{!agentBasis && <SourceMarks citations={card.citations} />}</p>
        {agentBasis && <p className="kb-st-basis" data-basis="agent">{NOT_FROM_MATERIALS}</p>}
        {card.explanation && (
          <p className="kb-st-pf__ex"><Icon name="analysis" size={14} /><span><b>Agent explanation</b> · {card.explanation}</span></p>
        )}
      </section>
      {(['again','good','easy'] as const).map(g=><span key={g} aria-hidden="true" className="s50c__stamp" data-g={g}>{GRADE_LABEL[g]}</span>)}
    </div>
  );
}

/** «I know this»: the card lifts with a stamp and drops out of sight. Reduced motion and jsdom: at once. */
function LeavingCard({ card, reduced, onDone }: { card: KbStudyCard; reduced: boolean; onDone: () => void }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const stamp = useRef<HTMLSpanElement | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || reduced || typeof el.animate !== 'function') { onDone(); return undefined; }
    stamp.current?.animate([{ opacity: 0, transform: 'translate(-50%,-50%) scale(.6)' },
      { opacity: 1, transform: 'translate(-50%,-50%) scale(1.08)', offset: 0.6 }, { opacity: 1, transform: 'translate(-50%,-50%) scale(1)' }],
    { duration: 260, fill: 'forwards', easing: 'ease-out' });
    const run = el.animate([
      { transform: pose(0), opacity: 1 },
      { transform: 'translateY(-26px) scale(1.03)', opacity: 1, offset: 0.33 },
      { transform: 'translateY(520px) rotate(7deg) scale(.96)', opacity: 0 },
    ], { duration: 780, easing: 'cubic-bezier(.5,0,.75,0)', fill: 'forwards' });
    run.onfinish = onDone;
    return () => { run.onfinish = null; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (
    <div ref={ref} className="kb-st-pc is-top is-leaving" style={{ zIndex: 70 }} aria-hidden="true">
      <div className="kb-st-pc__in">
        <section className="kb-st-pf kb-st-pf--front">
          <p className="kb-st-pf__q">{card.question}</p>
          {isAgentBasis(card) && <p className="kb-st-basis" data-basis="agent">{NOT_FROM_MATERIALS}</p>}
        </section>
      </div>
      <span ref={stamp} className="kb-st-stamp"><Icon name="check" size={18} />Got it</span>
    </div>
  );
}

function DonePile({ part, pile, onAgain, busy }: { part: KbStudyPart; pile: Pile; onAgain: () => void; busy: boolean }) {
  // A pass ends only when every card is known (Q1 p3 L5): what comes back sooner are the cards a skip
  // gave Again in this pass.
  const sooner = pile.again;
  return (
    <div className="kb-st-pdone" role="status">
      <b>All done</b>
      <span>
        {pile.known} known
        {sooner > 0 ? ` · ${sooner} ${sooner === 1 ? 'comes' : 'come'} back sooner by the schedule` : ''}
        {part.held_back > 0 ? ` · ${part.held_back} new ${part.held_back === 1 ? 'card waits' : 'cards wait'} for another day` : ''}
      </span>
      <button type="button" className="kb-st-knowit kb-st-knowit--quiet" disabled={busy} onClick={onAgain}>
        <Icon name="flip" size={14} />Go through again
      </button>
    </div>
  );
}
