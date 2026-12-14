import { useEffect, useId, useRef, useState } from 'react';
import type { FormEvent, KeyboardEvent as ReactKeyboardEvent } from 'react';
import { AnimatePresence, m, useIsPresent } from 'motion/react';
import type { BbNativeAnswer, BbNativeInteraction } from '../../api/bbCapabilities';
import { isElement } from '../../lib/isDom';
import type { KbQuestionAnswer, KbQuestionPart } from '../api/permissions';
import { PaperIcon } from '../paper/Icon';
import { useServices } from '../state/context';
import { useReducedMotion } from '../ui/motionLevel';
import { agentName } from './permission';

const KEYS = 4;

function optionNumber(event: KeyboardEvent) {
  if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.repeat || event.isComposing) { return; }
  if (isElement(event.target) && event.target.closest('input, textarea, [contenteditable=true]')) { return; }
  const n = Number(event.key);
  return Number.isInteger(n) && n >= 1 && n <= KEYS ? n : undefined;
}

type Row = { label: string; description?: string | null; recommended?: boolean; selected?: boolean };
type QuestionProps = {
  agent: string; title: string; rows: ReadonlyArray<Row>; live?: boolean; picking?: boolean;
  busy: boolean; pick: (index: number) => void; other: string; changeOther?: (value: string) => void;
  submitOther?: (event: FormEvent) => void; error?: string | null;
};

/** r053 questionHTML. BB wraps the whole set in a form, so its text fields share that submit. */
function Question({ agent, title, rows, live, picking, busy, pick, other, changeOther, submitOther, error }: QuestionProps) {
  const baseId = useId();
  const block = useRef<HTMLElement | null>(null);
  const still = useReducedMotion();
  const present = useIsPresent();
  const disabled = busy || !present;
  const Other = submitOther ? 'form' : 'div';
  useEffect(() => {
    if (picking) { block.current?.focus(); }
  }, [picking]);

  const onKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    const n = optionNumber(event.nativeEvent);
    if (disabled || !n || n > rows.length) { return; }
    event.preventDefault();
    pick(n - 1);
  };

  return (
    <m.section ref={block} className="q53" tabIndex={present ? 0 : -1} data-live={live ? '' : undefined}
      aria-label={`${agent} ${picking ? 'asked' : 'asks'}: ${title}`} onKeyDown={onKeyDown}
      {...(present ? {} : { inert: '', 'aria-hidden': true, style: { overflow: 'hidden' } })}
      exit={still ? { transition: { duration: 0 } } : {
        opacity: 0, height: 0, marginTop: 0, marginBottom: 0, transition: { duration: 0.28, ease: [0.16, 1, 0.3, 1] },
      }}>
      <div className={`q53__eyebrow${live ? ' is-live' : ''}`}>
        {live ? <><span className="perm__live" aria-hidden="true" />{agent} is waiting for your answer</>
          : picking ? `${agent} asked · your pick goes to ${agent} as a new message`
            : `${agent} asks · answer now or later — you can just type`}
      </div>
      <b className="q53__title">{title}</b>
      <ol className="q53__opts" aria-label="Options">
        {rows.map((row, i) => (
          <li key={i}>
            <button type="button" className="q53__opt" disabled={disabled} onClick={() => pick(i)}
              aria-pressed={row.selected} aria-label={`${row.label}${row.recommended ? ', recommended' : ''}`}
              aria-describedby={row.description ? `${baseId}-d${i}` : undefined}
              aria-keyshortcuts={i < KEYS ? String(i + 1) : undefined}>
              <kbd className="q53__n">{row.selected ? <PaperIcon name="check" /> : i + 1}</kbd>
              <span className="q53__t">
                <span className="q53__l">{row.label}{row.recommended && <span className="q53__rec">recommended</span>}</span>
                {row.description && <span className="q53__d" id={`${baseId}-d${i}`}>{row.description}</span>}
              </span>
            </button>
          </li>
        ))}
      </ol>
      {changeOther && (
        <Other className="q53__other" data-q53-other="" onSubmit={submitOther}>
          <PaperIcon name="pencil" />
          <input type="text" placeholder="Other answer…" aria-label="Other answer" maxLength={live ? 4096 : 2000}
            value={other} onChange={(e) => changeOther(e.target.value)} disabled={disabled}
            onKeyDown={(e) => { if (e.key === 'Escape' && other) { e.preventDefault(); e.stopPropagation(); changeOther(''); } }} />
          <kbd>↵</kbd>
        </Other>
      )}
      <p className="q53__hint">{rows.length > 1 ? `1–${Math.min(KEYS, rows.length)} to pick · ` : ''}
        {live ? 'the agent waits' : 'your next message also answers it'}</p>
      {error && <p className="kb-inline-error" role="alert">{error}</p>}
    </m.section>
  );
}

function QuestionDone({ agent, title, answer, chose, cancelled, pick }: {
  agent: string; title: string; answer?: string | null; chose: boolean; cancelled?: boolean; pick?: () => void;
}) {
  return (
    <div className="call q53-done" data-state={cancelled ? 'stopped' : 'ok'}
      role="group" aria-label={`${agent} asked: ${title}`}>
      <span className="call__ic"><PaperIcon name="circle-help" /></span>
      <span className="call__lb">{agent} asked <q>{title}</q>{' '}
        {pick && <>
          <span className="call__note">You wrote your own message</span>
          <button type="button" className="q53__pick" onClick={pick}>Pick an option</button>
        </>}
        {answer && <span className="q53-done__a">
          <span className="call__note">{chose ? 'You chose' : 'You answered'}</span> <b>{answer}</b>
        </span>}
        {cancelled && <span className="call__note">Cancelled</span>}
      </span>
    </div>
  );
}

/** An inline question does not block the composer. Picking again sends a new message. */
export function QuestionBlock({ chatId, part }: { chatId: string; part: KbQuestionPart }) {
  const { chats } = useServices();
  const agent = agentName(part.engine);
  const [picking, setPicking] = useState(false);
  const [other, setOther] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Number the displayed rows but submit the original option index.
  const rows = part.options.map((o, index) => ({ ...o, index }))
    .sort((a, b) => Number(b.recommended) - Number(a.recommended));

  const send = async (body: KbQuestionAnswer) => {
    if (busy) { return; }
    setBusy(true);
    setError(null);
    const res = await chats.getState().answer(chatId, part.id, body);
    setBusy(false);
    if (!res.ok) { setError(res.error); }
    else { setPicking(false); }
  };
  const submitOther = (event: FormEvent) => {
    event.preventDefault();
    const text = other.trim();
    if (text) { void send({ text }); }
  };

  const active = part.status === 'pending' || (part.status === 'superseded' && picking);
  const chose = part.options.some((o) => o.label === part.answer);
  return (
    <AnimatePresence initial={false} mode="wait">
      {active ? (
        <Question key="ask" agent={agent} title={part.question} rows={rows} busy={busy} picking={picking}
          pick={(i) => void send({ option_index: rows[i]!.index })} error={error}
          other={other} changeOther={part.allow_other ? setOther : undefined} submitOther={submitOther} />
      ) : (
        <QuestionDone key="done" agent={agent} title={part.question} chose={chose}
          answer={part.status === 'answered' ? part.answer : null} cancelled={part.status === 'cancelled'}
          pick={part.status === 'superseded' ? () => setPicking(true) : undefined} />
      )}
    </AnimatePresence>
  );
}

type NativeQuestion = Extract<BbNativeInteraction, { kind: 'question' }>;
type NativeFormProps = { part: NativeQuestion; busy: boolean; send: (answers: Array<BbNativeAnswer>) => void };

/** A native BB request waits for one resolution, including when it contains several questions. */
export function QuestionCard({ part, busy, send, answers, agentName: agent = 'The agent' }: NativeFormProps & {
  agentName?: string; answers?: ReadonlyArray<BbNativeAnswer>;
}) {
  return (
    <AnimatePresence initial={false} mode="wait">
      {answers ? <>{part.questions.map((q) => {
        const answer = answers.find((a) => a.questionId === q.id);
        if (!answer) { return null; }
        const labels = q.options.filter((o) => answer.selected.includes(o.value)).map((o) => o.label);
        if (answer.freeText) { labels.push(answer.freeText); }
        return labels.length ? <QuestionDone key={q.id} agent={agent} title={q.prompt}
          chose={!answer.freeText} answer={labels.join(', ')} /> : null;
      })}</> : <NativeQuestionForm key="ask" part={part} agent={agent} busy={busy} send={send} />}
    </AnimatePresence>
  );
}

function NativeQuestionForm({ part, busy, send, agent }: NativeFormProps & { agent: string }) {
  const [draft, setDraft] = useState(new Map<string, BbNativeAnswer>());
  const form = useRef<HTMLFormElement>(null);
  const disabled = !useIsPresent() || busy;
  // Live questions also accept digits before focus enters the card (chat53.js).
  useEffect(() => {
    if (disabled) { return undefined; }
    const pick = (event: KeyboardEvent) => {
      const n = optionNumber(event);
      if (!n || (isElement(event.target) && event.target.closest('.q53, [role=dialog], [role=menu]'))) { return; }
      const active = document.querySelector('.th__ask .q53[data-live]');
      if (!active || !form.current?.contains(active) || active.closest('[hidden], [inert]')) { return; }
      const option = active.querySelectorAll<HTMLButtonElement>('.q53__opt')[n - 1];
      if (option) { event.preventDefault(); option.click(); }
    };
    document.addEventListener('keydown', pick);
    return () => document.removeEventListener('keydown', pick);
  }, [disabled]);
  const change = (questionId: string, value: Partial<Pick<BbNativeAnswer, 'selected' | 'freeText'>>) => {
    setDraft((previous) => new Map(previous).set(questionId,
      { ...(previous.get(questionId) ?? { questionId, selected: [] }), ...value }));
  };
  const missing = part.questions.some((q) => q.required
    && !draft.get(q.id)?.selected.length && !draft.get(q.id)?.freeText?.trim());
  const immediate = part.questions.length === 1 && !part.questions[0]?.multiSelect;
  const collect = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (disabled || missing) { return; }
    const values = [...draft.values()].map(({ questionId, selected, freeText }) =>
      freeText?.trim() ? { questionId, selected, freeText } : { questionId, selected });
    if (!immediate || values[0]?.freeText?.trim()) { send(values); }
  };
  return (
    <form ref={form} className="th__ask" aria-label="Agent question" onSubmit={collect}>
      {part.questions.map((q) => {
        const selected = draft.get(q.id)?.selected ?? [];
        const pick = (index: number) => {
          const value = q.options[index]!.value;
          if (immediate) { send([{ questionId: q.id, selected: [value] }]); return; }
          change(q.id, { selected: !q.multiSelect ? [value]
            : selected.includes(value) ? selected.filter((v) => v !== value) : [...selected, value] });
        };
        return (
          <Question key={q.id} live agent={agent} title={q.prompt} busy={disabled} pick={pick}
            rows={q.options.map((o) => ({ ...o, selected: immediate ? undefined : selected.includes(o.value) }))}
            other={draft.get(q.id)?.freeText ?? ''}
            changeOther={q.allowFreeText ? (freeText) => change(q.id, { freeText }) : undefined} />
        );
      })}
      {!immediate && <button type="submit" className="btn fill sm" disabled={missing || disabled} aria-busy={busy}>Send answer</button>}
    </form>
  );
}
