import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { DragEvent, PointerEvent, RefObject } from 'react';
import { createPortal } from 'react-dom';
import type { AgentPlan } from '../../api/bbPlan';
import { planMessage } from '../../api/bbPlan';
import { agentName } from '../chat/permission';
import { PaperIcon } from '../paper/Icon';
import { useServices } from '../state/context';
import { changed, changesForAgent, editable, moveStep, projectDraft } from './planDraft';
import type { PlanDraft, Step } from './planDraft';

interface Props {
  composer: RefObject<HTMLDivElement | null>;
  chatId: string;
  plan: AgentPlan;
  waiting: boolean;
  working: boolean;
}

export const AgentPlanSheet = memo(function AgentPlanSheet({ composer, chatId, plan, waiting, working }: Props) {
  const { chats, composer: bus } = useServices();
  const { planDrafts } = bus.getState();
  const [draft, setDraft] = useState(() => planDrafts.get(chatId));
  const [where, setWhere] = useState<'side' | 'bar'>('bar');
  const [open, setOpen] = useState(false);
  const [edit, setEdit] = useState<string>();
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const sheet = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const pinned = useRef(false);
  const timer = useRef<number | undefined>(undefined);
  const drag = useRef<string | undefined>(undefined);
  const over = useRef<HTMLElement | null>(null);
  const rows = projectDraft(plan, draft);
  const live = rows.filter((s) => !s.rm);
  const current = live.findIndex((s) => s.status === 'in_progress');
  const completed = live.filter((s) => s.status === 'completed').length;
  const done = completed === live.length;
  const k = current < 0 ? completed + 1 : current + 1;
  const summary = done ? 'done · ' + live.length + ' of ' + live.length : k + ' of ' + live.length;
  const n = rows.filter(changed).length;
  const changes = n + (n === 1 ? ' change' : ' changes');
  const sent = !!draft?.sent && plan.sourceSeq === draft.seq;
  const at = new Date(plan.updated_at);
  const status = (s: Step) => s.status === 'completed' ? 'done'
    : s.status === 'in_progress' ? waiting ? 'wait' : 'run' : 'todo';

  function save(next?: PlanDraft) {
    if (next) { planDrafts.set(chatId, next); } else { planDrafts.delete(chatId); }
    setDraft(next);
    setError('');
  }
  function change(next: Array<Step>) {
    if (!sending) { save(next.some(changed) ? { seq: plan.sourceSeq, rows: next } : undefined); }
  }
  useLayoutEffect(() => {
    const cmp = composer.current;
    const dock = cmp?.closest('.ch-dock');
    if (!cmp || !dock) { return; }
    const measure = () => setWhere(cmp.getBoundingClientRect().left - dock.getBoundingClientRect().left > 150 ? 'side' : 'bar');
    measure();
    if (typeof ResizeObserver === 'undefined') { return; }
    const observer = new ResizeObserver(measure);
    observer.observe(cmp);
    observer.observe(dock);
    return () => observer.disconnect();
  }, [composer]);

  useEffect(() => {
    if (draft && draft.seq !== plan.sourceSeq) {
      const next = projectDraft(plan, draft);
      save(next.some(changed) ? { seq: plan.sourceSeq, rows: next } : undefined);
      setEdit(undefined);
    }
  }, [draft, plan]);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  function show(value: boolean, pin = false) {
    window.clearTimeout(timer.current);
    pinned.current = pin;
    setOpen(value);
  }
  useEffect(() => {
    if (!open) { return; }
    const outside = (e: globalThis.PointerEvent) => {
      if (e.target instanceof Node && (sheet.current?.contains(e.target) || button.current?.contains(e.target))) { return; }
      if (!edit && !drag.current) { show(false); }
    };
    const escape = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing) { return; }
      e.preventDefault();
      e.stopPropagation();
      if (edit) { setEdit(undefined); return; }
      show(false);
      button.current?.focus();
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape, true);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape, true);
    };
  }, [open, edit]);
  function enter(e: PointerEvent) {
    if (e.pointerType === 'touch') { return; }
    window.clearTimeout(timer.current);
    if (!open) { timer.current = window.setTimeout(() => show(true), 160); }
  }
  function leave() {
    window.clearTimeout(timer.current);
    if (open) {
      timer.current = window.setTimeout(() => {
        if (!pinned.current && !edit && !drag.current && !sheet.current?.contains(document.activeElement)) { show(false); }
      }, 320);
    }
  }
  function start(id: string) {
    pinned.current = true;
    setEdit(id);
  }
  function commit(value: string) {
    const text = value.trim();
    setEdit(undefined);
    if (!text) { return; }
    if (edit === 'new') {
      change([...rows, { id: crypto.randomUUID(), status: 'pending', position: -1, text, add: true }]);
    } else {
      change(rows.map((s) => {
        if (s.id !== edit || !editable(s) || text === s.text) { return s; }
        const was = s.was ?? s.text;
        return { ...s, text, was: s.add || was === text ? undefined : was };
      }));
    }
  }
  const focusInput = useCallback((node: HTMLInputElement | null) => {
    if (node) { node.focus(); node.setSelectionRange(node.value.length, node.value.length); }
  }, []);
  function input(label: string, step?: Step) {
    return <input key={step?.id ?? 'new'} className="pl53-in" aria-label={label} data-pl53-in={step?.id ?? 'new'}
      defaultValue={step?.text} placeholder={step ? undefined : 'What should the agent also do?'}
      ref={focusInput}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); e.stopPropagation(); commit(e.currentTarget.value); }
      }}
      onBlur={(e) => {
        if (e.currentTarget.isConnected && !(e.relatedTarget instanceof Element && e.relatedTarget.closest('[data-act="pl53-discard"]'))) {
          commit(e.currentTarget.value);
        }
      }} />;
  }
  const clearDrag = () => {
    if (over.current) { delete over.current.dataset.over; over.current = null; }
    drag.current = undefined;
  };
  function dragOver(e: DragEvent<HTMLElement>) {
    if (!drag.current) { return; }
    e.preventDefault();
    if (over.current) { delete over.current.dataset.over; }
    over.current = e.currentTarget;
    if (over.current.classList.contains('pl53-r')) { over.current.dataset.over = 'before'; }
  }
  function drop(e: DragEvent, before: string) {
    if (!drag.current) { return; }
    e.preventDefault();
    e.stopPropagation();
    change(moveStep(rows, drag.current, 0, before));
    clearDrag();
  }
  async function send() {
    if (!n || sending) { return; }
    setSending(true);
    const text = planMessage(changesForAgent(rows));
    const response = await chats.getState().send({ text, mentions: [], quotes: [], attachments: [] }, {}, { draftChatId: chatId, steer: working });
    setSending(false);
    if (!response.ok) { setError(response.error); return; }
    if (planDrafts.get(chatId) !== draft) { return; }
    save({ seq: plan.sourceSeq, sent: true, rows: live.map((s, position) => ({
      id: s.id, status: s.status, position, text: s.text, sent: changed(s),
    })) });
  }
  let index = 0;
  const btn = <button type="button" className={'pl53-btn pl53-btn--' + where} data-act="pl53-btn" data-done={done}
    ref={button} aria-haspopup="dialog" aria-expanded={open} aria-label={'Plan, ' + summary + (n ? ', ' + changes + ' not sent' : '')}
    onPointerEnter={enter} onPointerLeave={leave} onClick={() => { if (!edit) { const next = !(open && pinned.current); show(next, next); } }}>
    {done ? <PaperIcon name="check" /> : live.length <= 9 && <span className="pl53-seg" aria-hidden="true">
      {live.map((s) => <i key={s.id} data-st={status(s)} />)}</span>}
    <span>Plan</span><span className="n tnum">{done ? 'done' : Math.max(1, current + 1 || completed) + '/' + live.length}</span>
    {!!n && <i className="chg" aria-hidden="true" />}
  </button>;
  const dialog = <div className={'pl53-sheet pl53-sheet--' + where} role="dialog" aria-label="Plan" hidden={!open}
    ref={sheet} onPointerEnter={enter} onPointerLeave={leave}>
    <div className="pl53-h"><b>Plan</b><span className="tnum">{summary}</span>
      <span className="pl53-by">{agentName(plan.agent)} · {at.getHours()}:{String(at.getMinutes()).padStart(2, '0')}</span></div>
    <ol className="pl53-l" aria-label="Plan steps">
      {rows.map((s) => {
        if (!s.rm) { ++index; }
        const number = index;
        const st = status(s);
        const canEdit = editable(s) && !sending && !sent;
        const flag = s.add ? 'new' : s.was !== undefined ? 'edited' : s.moved ? 'moved' : s.sent ? 'sent' : '';
        const mark = s.rm ? <span className="pl53-m" data-st="rm">–</span>
          : st === 'todo' ? <span className="pl53-m tnum" data-st="todo">{number}</span>
          : <span className="pl53-m" data-st={st}>{st === 'done' ? <PaperIcon name="check" /> : <i />}</span>;
        if (edit === s.id && canEdit) {
          return <li key={s.id} className="pl53-r" data-st="todo" data-id={s.id} data-editing="true">{mark}{input('Step ' + number, s)}</li>;
        }
        return <li key={s.id} className="pl53-r" data-st={st} data-id={s.id} draggable={canEdit || undefined} data-rm={s.rm || undefined}
          onKeyDown={(e) => {
            if (canEdit && e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
              e.preventDefault(); e.stopPropagation();
              change(moveStep(rows, s.id, e.key === 'ArrowUp' ? -1 : 1));
            }
          }}
          onDragStart={(e) => {
            if (!canEdit) { return; }
            drag.current = s.id;
            e.dataTransfer.effectAllowed = 'move';
            e.dataTransfer.setData('text/plain', s.text);
            e.currentTarget.dataset.drag = 'true';
          }}
          onDragOver={st === 'todo' ? dragOver : undefined} onDrop={st === 'todo' ? (e) => drop(e, s.id) : undefined}
          onDragEnd={(e) => { delete e.currentTarget.dataset.drag; clearDrag(); }}>
          {mark}<span className="pl53-t" data-act={canEdit ? 'pl53-edit' : undefined} data-id={canEdit ? s.id : undefined}
            onClick={canEdit ? () => start(s.id) : undefined}>{s.text}</span>
          {!s.rm && (flag ? <span className="pl53-f">{flag}</span> : st === 'wait' && <span className="pl53-w">waiting for you</span>)}
          {s.rm ? <button type="button" className="pl53-undo" data-act="pl53-undo" data-id={s.id} disabled={sending}
            onClick={() => change(rows.map((x) => x === s ? { ...x, rm: false } : x))}>Undo</button>
            : canEdit && <span className="pl53-a">
              <button type="button" className="ib xs" data-act="pl53-edit" data-id={s.id} aria-label={'Reword step ' + number}
                data-tip="Reword" onClick={() => start(s.id)}><PaperIcon name="pencil" /></button>
              <button type="button" className="ib xs" data-act="pl53-rm" data-id={s.id} aria-label={'Remove step ' + number}
                data-tip="Remove" onClick={() => {
                  pinned.current = true;
                  change(s.add ? rows.filter((x) => x !== s) : rows.map((x) => x === s ? { ...x, rm: true } : x));
                  requestAnimationFrame(() => sheet.current?.querySelector<HTMLButtonElement>('.pl53-undo[data-id="' + s.id + '"]')?.focus());
                }}><PaperIcon name="x" /></button>
              <span className="pl53-grip" aria-hidden="true" title="Drag to reorder · Alt+↑↓" />
            </span>}
        </li>;
      })}
      {!done && !sent && (edit === 'new'
        ? <li className="pl53-r" data-st="todo" data-editing="true"><span className="pl53-m" data-st="todo"><PaperIcon name="plus" /></span>{input('New step')}</li>
        : <li className="pl53-add" onDragOver={dragOver} onDrop={(e) => drop(e, 'end')}>
          <button type="button" data-act="pl53-add" disabled={sending} onClick={() => start('new')}><PaperIcon name="plus" /><span>Add a step</span></button>
        </li>)}
    </ol>
    {n ? <div className="pl53-ft"><span>{changes}</span><span className="sp" />
      <button type="button" className="btn ghost sm" data-act="pl53-discard" disabled={sending} onClick={() => { setEdit(undefined); save(); }}>Discard</button>
      <button type="button" className="btn fill sm" data-act="pl53-send" disabled={sending} onClick={() => void send()}>Send to agent</button>
    </div> : sent ? <div className="pl53-ft m">Sent. The agent reads it after its current step.</div>
      : !done && <div className="pl53-ft m">{working ? 'Steps not started yet can be changed. The agent reads changes after its current step.'
        : 'Steps not started yet can be changed. Changes go to the agent as a message.'}</div>}
    {error && <p role="alert" className="pl53-ft m">{error}</p>}
  </div>;
  return <>{where === 'bar' && btn}{composer.current && createPortal(<>{where === 'side' && btn}{dialog}</>, composer.current)}</>;
});
