import { useEffect, useRef, useState } from 'react';
import type { PointerEvent } from 'react';
import { Icon, get, go, invalidate, openReader, report, send, toast, useData, useLook, useReader } from '../core';
import type { KbCitation, KbStudyCard, KbStudyGradeIn, KbStudyOverview, KbStudyPart } from '../types';
import { Perch } from '../composer/Animals';

import { $$, clamp, plural } from '../reference/core';
import { DIR, grades } from './reference';
import { MarkUnclear } from './Unclear';

type Grade = KbStudyGradeIn['grade'];

export function citeName(c: KbCitation) {
  const pos = typeof c.page === 'number' ? 'p. ' + c.page : typeof c.start_ms === 'number' ?
    Math.floor(c.start_ms / 60_000) + ':' + String(Math.floor(c.start_ms / 1000) % 60).padStart(2, '0') : '§' + c.seg;
  return [c.material_title, pos].filter(Boolean).join(', ');
}

export function ask(block: KbStudyPart, prompt: string) {
  go('chats', { d: block.id, title: block.title, prompt });
}

export function useReviewMode() {
  useEffect(() => {
    const frame = document.querySelector<HTMLElement>('.kb-app');
    const page = document.querySelector<HTMLElement>('.sm-pg')?.parentElement;
    const modal = document.querySelector<HTMLElement>('.rvw');
    if (!frame || !modal) {return;}
    frame.dataset.review = 'on';
    if (page) {page.inert = true;}
    if (!modal.contains(document.activeElement)) {modal.focus({preventScroll:true});}
    function tab(e:KeyboardEvent) {
      if (!modal || e.key !== 'Tab' || e.defaultPrevented || document.querySelector('.scrim,.pop,.kb-app[data-aside=open]')) {return;}
      const items = $$('button:enabled,input:enabled,textarea:enabled,[tabindex="0"]', modal)
        .filter(el => el.tabIndex >= 0 && el.getClientRects().length);
      const first = items.at(0), last = items.at(-1);
      if (!first || !last) {return;}
      if (!modal.contains(document.activeElement) || document.activeElement === modal ||
          document.activeElement === (e.shiftKey ? first : last)) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      }
    }
    document.addEventListener('keydown', tab);
    return () => {
      delete frame.dataset.review;
      if (page) {page.inert = false;}
      document.removeEventListener('keydown', tab);
    };
  }, []);
}

export function useSessionKeys(handle: (event: KeyboardEvent) => void, disabled = false) {
  const reader = useReader();
  useEffect(() => {
    if (reader || disabled) {return;}
    function keys(e: KeyboardEvent) {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || e.isComposing || e.repeat ||
        document.querySelector('.scrim, .pop')) {return;}
      handle(e);
      if (e.defaultPrevented) {e.stopPropagation();}
    }
    document.addEventListener('keydown', keys, true);
    return () => document.removeEventListener('keydown', keys, true);
  }, [reader, disabled, handle]);
}

function Finished({block, close}: {block: KbStudyPart; close: () => void}) {
  const look = useLook();
  const stats = useData('study:overview', () => get<KbStudyOverview>('/kb/study/overview'));
  const tomorrow = stats.data?.forecast[1]?.count;
  const again = block.cards.filter(card => card.graded === 'again');
  const count = block.cards.length;
  return <div className="s50c s50c--done">
    {look.animals && !!look.zoo.length && <Perch className="s50c__pet" kind={look.zoo[(count + 2) % look.zoo.length]} size={15} cell={5} seed={11}/>}
    <h2>That&apos;s it for now</h2>
    <p>{plural(count, 'card', 'cards')} · {count - again.length} came back easily{again.length ? ' · ' + again.length + ' will come round again soon' : ''}.</p>
    {typeof tomorrow === 'number' && tomorrow > 0 && <p className="t-meta">Tomorrow: {plural(tomorrow, 'card', 'cards')}, about {plural(Math.ceil(tomorrow / 2), 'minute', 'minutes')}.</p>}
    <div className="s50c__acts">
      <button type="button" className="btn fill lg" autoFocus onClick={close}>Done</button>
      {again[0] && <button type="button" className="btn ghost lg" onClick={() => ask(block, 'Объясни ещё раз сложные карточки из колоды «' + block.title + '». ' + again.slice(0, 5).map(c => c.question).join(' '))}>
        <Icon name="message-circle"/>Talk through the tricky one</button>}
    </div>
  </div>;
}

function dragGrade(dx: number, dy: number): Grade | null {
  return dy < -90 && Math.abs(dx) < 120 ? 'easy' : dx < -90 ? 'again' : dx > 90 ? 'good' : null;
}

function Flashcard({card, index, block, close, onGraded}: {
  card: KbStudyCard; index: number; block: KbStudyPart; close: () => void; onGraded: (b: KbStudyPart) => void;
}) {
  const calm = useLook().motion === 'calm';
  const [shown, flip] = useState(false);
  const [unclear, mark] = useState(!!card.unclear);
  const [hint, setHint] = useState(0);
  const [busy, setBusy] = useState(false);
  const locked = useRef(false);
  const top = useRef<HTMLDivElement>(null);
  const origin = useRef<{x: number; y: number; id: number; moved: boolean}>();
  const words = card.answer.trim().split(/\s+/);
  const reveal = () => {
    top.current?.focus({preventScroll:true});
    setHint(n => Math.max(1, Math.min(n + 2, words.length - 1)));
  };
  const hintText = words.length === 1 ? Array.from(words[0] ?? '')[0] ?? '' : words.slice(0, hint).join(' ');
  const cite = card.citations.find(c => c.available);
  useEffect(() => { top.current?.focus({preventScroll:true}); }, []);
  function reset() {
    const el = top.current;
    if (!el) {return;}
    el.style.transition = '';
    el.style.transform = '';
    $$('.s50c__stamp', el).forEach(stamp => { stamp.style.opacity = '0'; });
  }
  async function grade(value: Grade) {
    if (!shown || locked.current) {return;}
    locked.current = true;
    setBusy(true);
    const el = top.current;
    const [dx, dy] = DIR[value];
    const flight = !calm && el ? el.animate([
      {transform: el.style.transform || 'rotateY(180deg)', opacity: 1},
      {transform: 'translate(' + dx * 620 + 'px,' + (dy * 420 + 30) + 'px) rotate(' + dx * 16 + 'deg) rotateY(180deg)', opacity: 0}
    ], {duration: 260, easing:'cubic-bezier(.4,0,.8,.4)', fill:'forwards'}) : null;
    try {
      const [updated] = await Promise.all([
        send<KbStudyPart>('POST', '/kb/study/' + block.id + '/grade', { item_id: card.id, grade: value }),
        flight?.finished.catch(() => undefined),
      ]);
      onGraded(updated);
    } catch (error) {
      flight?.cancel();
      reset();
      locked.current = false;
      setBusy(false);
      report(error);
    }
  }
  useSessionKeys(event => {
    const key = event.key.toLowerCase();
    if ((key === ' ' || key === 'enter') && document.activeElement?.closest('button')) {return;}
    const gradeKey = grades.find(x => x[2] === key)?.[0];
    if (key === 'escape') {close();}
    else if (!shown && (key === ' ' || key === 'enter')) {flip(true);}
    else if (!shown && key === 'h') {reveal();}
    else if (shown && gradeKey) {void grade(gradeKey);}
    else {return;}
    event.preventDefault();
  });
  function move(e: PointerEvent<HTMLDivElement>) {
    const drag = origin.current;
    if (!drag || drag.id !== e.pointerId || locked.current) {return;}
    const scale = (e.currentTarget as HTMLElement & {currentCSSZoom?:number}).currentCSSZoom || 1;
    const dx = (e.clientX - drag.x) / scale, dy = (e.clientY - drag.y) / scale;
    if (Math.hypot(dx, dy) < 6 && !drag.moved) {return;}
    drag.moved = true;
    const el = e.currentTarget;
    el.style.transition = 'none';
    el.style.transform = 'translate(' + dx + 'px,' + dy + 'px) rotate(' + dx * .06 + 'deg)' + (shown ? ' rotateY(180deg)' : '');
    const next = shown ? dragGrade(dx, dy) : null;
    $$('.s50c__stamp', el).forEach(stamp => {
      stamp.style.opacity = stamp.dataset.g === next ? String(clamp((Math.max(Math.abs(dx), -dy) - 60) / 80, 0, 1)) : '0';
    });
  }
  function release(e: PointerEvent<HTMLDivElement>) {
    const drag = origin.current;
    if (!drag || drag.id !== e.pointerId) {return;}
    origin.current = undefined;
    if (e.type === 'pointercancel') { reset(); return; }
    if (!drag.moved) { flip(true); return; }
    const scale = (e.currentTarget as HTMLElement & {currentCSSZoom?:number}).currentCSSZoom || 1;
    const next = dragGrade((e.clientX - drag.x) / scale, (e.clientY - drag.y) / scale);
    if (shown && next) { void grade(next); return; }
    if (!shown && Math.hypot(e.clientX - drag.x, e.clientY - drag.y) / scale > 60) {toast('Turn the card first, then drag it to grade');}
    reset();
  }
  return <>
    <div className="s50r__deck">
      {[2, 1].map(n => n + index < block.total &&
        <div key={n} className="s50c s50c--back" data-depth={n} aria-hidden="true"><div className="s50c__face"/></div>)}
      <div className={'s50c s50c--top' + (shown ? ' is-flipped' : '')} tabIndex={0} ref={top}
        aria-label={'Card ' + (index + 1) + ' of ' + block.total + '. ' + (shown ? 'Answer shown' : 'Press Space to see the answer')}
        onPointerDown={e => {
          if (e.button || !e.isPrimary || busy || e.nativeEvent.composedPath().some(node => 'tagName' in node && node.tagName === 'BUTTON')) {return;}
          origin.current = { x:e.clientX, y:e.clientY, id:e.pointerId, moved:false };
          e.currentTarget.setPointerCapture(e.pointerId);
        }} onPointerMove={move} onPointerUp={release} onPointerCancel={release}>
        <div className="s50c__in">
          <div className="s50c__face s50c__front" aria-hidden={shown} style={{overflowY:'auto'}}>
            <small>Question · {index + 1} of {block.total}</small><h2>{card.question}</h2>
            <p className="s50c__hint" aria-live="polite">{hint ? hintText + '…' : ''}</p>
            <span className="s50c__tap">Space to turn · H for a hint</span>
          </div>
          <div className="s50c__face s50c__backf" aria-hidden={!shown} style={{overflowY:'auto'}}>
            <small>Answer</small><p className="s50c__a">{card.answer}</p>
            {cite && <button type="button" tabIndex={shown ? 0 : -1} className="rvw-src" data-act="sm-src" onClick={() => openReader('material', cite.material_id, cite.seg)}><Icon name="quote"/>{citeName(cite)}</button>}
          </div>
        </div>
        {grades.map(([g,label]) => g !== 'hard' && <span className="s50c__stamp" aria-hidden="true" key={g} data-g={g}>{label}</span>)}
      </div>
    </div>
    <div className="s50r__under">
      {shown ? <div className="rvw-grades s50r__grades" role="group" aria-label="How well did you remember?">
        {grades.map(([g, label, key]) => <button type="button" key={g} data-act="s50-grade" className="rvw-g" disabled={busy} data-g={g} onClick={() => void grade(g)}>
          <span className="rvw-g__l">{label}</span><span className="rvw-g__t">{card.intervals[g] ?? 'Practice'}</span><kbd>{key}</kbd>
        </button>)}
      </div> : <div className="s50r__pre">
        <button type="button" className="btn fill lg" data-act="s50-flip" onClick={() => flip(true)}>Show answer<kbd>Space</kbd></button>
        <button type="button" className="btn ghost lg" data-act="s50-hint" onClick={reveal}>Hint<kbd>H</kbd></button>
      </div>}
      <div className="sm-ask-actions">
        <MarkUnclear blockId={block.id} item={{id:card.id,unclear}} disabled={busy} onChange={mark}/>
        <button type="button" className="rvw-ask" data-act="sm-ask-card" onClick={() => ask(block, 'Объясни карточку: «' + card.question + '»')}><Icon name="message-circle"/>Ask about this card</button>
      </div>
    </div>
  </>;
}

export default function Review({initial, five, close}: {initial: KbStudyPart; five: boolean; close: () => void}) {
  useReviewMode();
  const [block, set] = useState(initial);
  useEffect(() => () => {
    invalidate('study:overview');
    invalidate('study:deck:');
  }, []);
  const i = block.position;
  const card = block.cards[i];
  useSessionKeys(e => {
    if (!card && e.key === 'Escape') { e.preventDefault(); close(); }
  });
  return <section className="rvw s50r" tabIndex={-1} role="dialog" aria-modal="true" aria-label="Review">
    <div className="s50r__top"><span className="rvw-deck">{block.title}{five && ' · five cards'}</span>
      <div className="s50r__prog" role="progressbar" aria-label="Review progress" aria-valuemin={0} aria-valuemax={block.total} aria-valuenow={i}>
        <i style={{transform: 'scaleX(' + i / Math.max(1, block.total) + ')'}}/>
      </div>
      <span className="s50r__n tnum">{Math.min(i + 1, block.total)} / {block.total}</span>
      <button type="button" className="ib" data-act="sm-close" aria-label="Close review" data-tip="Esc" data-tip-pos="below" onClick={close}><Icon name="x"/></button>
    </div>
    <div className="s50r__stage">{card ?
      <Flashcard key={card.id} card={card} block={block} index={i} close={close} onGraded={next => {
        if (next.position >= next.total || !document.querySelector('.s50r')) {invalidate('study:overview');}
        set(next);
      }}/> : <Finished block={block} close={close}/>}</div>
  </section>;
}
