import { createContext, useContext, useEffect, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import type { KbMessage } from '../../api/kb/types.gen';
import type {
  BbCapabilityRequest, BbNativeAnswer, BbNativeApprovalKind, BbNativeInteraction,
  BbProductInteraction, BbSkill, BbTokenCounts, BbUsage,
} from '../../api/bbCapabilities';
import { Button } from '../ui';
import { useServices } from '../state/context';

const approvalTitle: Record<BbNativeApprovalKind, string> = {
  command: 'Run command', file_change: 'Change file', tool_use: 'Use tool',
  plan: 'Approve plan', permission_grant: 'Grant permission',
};
const productState = {
  pending: 'Waiting for your decision', allowed: 'Allowed', denied: 'Denied', cancelled: 'Cancelled', undone: 'Undone',
};
const number = (value: number | null | undefined) =>
  value === null || value === undefined ? 'Not reported' : value.toLocaleString();

type Question = Extract<BbNativeInteraction, { kind: 'question' }>;

function QuestionCard({ part, busy, send }: { part: Question; busy: boolean; send: (answers: Array<BbNativeAnswer>) => void }) {
  const [draft, setDraft] = useState(new Map<string, BbNativeAnswer>());
  const change = (questionId: string, value: Partial<Pick<BbNativeAnswer, 'selected' | 'freeText'>>) => {
    setDraft((previous) => new Map(previous).set(questionId,
      { ...(previous.get(questionId) ?? { questionId, selected: [] }), ...value }));
  };
  const collect = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    send([...draft.values()].map(({ questionId, selected, freeText }) =>
      freeText?.trim() ? { questionId, selected, freeText } : { questionId, selected }));
  };
  const missing = part.questions.some((q) => q.required
    && !draft.get(q.id)?.selected.length && !draft.get(q.id)?.freeText?.trim());
  return (
    <form className="kb-perm" aria-label="Agent question" onSubmit={collect}>
      {part.questions.map((q) => {
        const selected = draft.get(q.id)?.selected ?? [];
        return (
          <fieldset key={q.id} disabled={busy}>
            <legend>{q.prompt}</legend>
            {q.options.map((option) => (
              <label key={option.value}>
                <input type={q.multiSelect ? 'checkbox' : 'radio'} name={part.id + '/' + q.id} value={option.value}
                  checked={selected.includes(option.value)}
                  onChange={(event) => change(q.id, { selected: q.multiSelect
                    ? event.target.checked ? [...selected, option.value] : selected.filter((value) => value !== option.value)
                    : [option.value] })} />
                {option.label}{option.description ? ' · ' + option.description : ''}
              </label>
            ))}
            {q.allowFreeText && <label>Answer
              <textarea maxLength={4096} value={draft.get(q.id)?.freeText ?? ''}
                onChange={(event) => change(q.id, { freeText: event.target.value })} />
            </label>}
          </fieldset>
        );
      })}
      <Button type="submit" size="sm" variant="fill" disabled={missing || busy} busy={busy}>Send answer</Button>
    </form>
  );
}

function UsageCounts({ label, counts }: { label: string; counts: BbTokenCounts | null }) {
  return (
    <dl aria-label={label}>
      <dt>{label} input</dt><dd>{number(counts?.input)}</dd>
      <dt>Output</dt><dd>{number(counts?.output)}</dd>
      <dt>Cached input</dt><dd>{number(counts?.cachedInput)}</dd>
      <dt>Cache read</dt><dd>{number(counts?.cacheReadInput)}</dd>
      <dt>Cache write</dt><dd>{number(counts?.cacheWriteInput)}</dd>
      <dt>Reasoning output</dt><dd>{number(counts?.reasoningOutput)}</dd>
    </dl>
  );
}

type TurnControls = (messageId: string | null, itemId: string | null) => ReactNode;
const noControls: TurnControls = () => null;
const BbTurnContext = createContext<TurnControls>(noControls);

export function BbTurnControl({ messageId, itemId = null }: { messageId: string; itemId?: string | null }) {
  return useContext(BbTurnContext)(messageId, itemId);
}

interface Props {
  chatId: string | null;
  cursor: number | string | null;
  messages: ReadonlyArray<KbMessage>;
  children: (panel: ReactNode) => ReactNode;
  onBranch?: () => void;
  onUseSkill?: (command: string) => void;
  hasWorkspaceArtifacts?: boolean;
}

type Snapshot = { chatId: string; native: ReadonlyArray<BbNativeInteraction>; product: ReadonlyArray<BbProductInteraction> };

export function BbChatCapabilities({ chatId, cursor, messages, onBranch, onUseSkill, hasWorkspaceArtifacts, children }: Props) {
  const { bridge: { bbCapability: call } } = useServices();
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<{ chatId: string; message: string } | null>(null);
  const [skillsOpen, setSkillsOpen] = useState(false);
  const [usageOpen, setUsageOpen] = useState(false);
  const [usage, setUsage] = useState<{ chatId: string; result: BbUsage } | null>(null);
  const [skills, setSkills] = useState<{ chatId: string; rows: ReadonlyArray<BbSkill> } | null>(null);
  const [details, setDetails] = useState<{ chatId: string; id: string; content: string } | null>(null);

  useEffect(() => {
    if (!call || !chatId) {return;}
    let current = true;
    let running = false;
    const update = async () => {
      if (running) {return;}
      running = true;
      try {
        const [native, product] = await Promise.allSettled([
          call({ op: 'interactions.list', chatId }), call({ op: 'product.list', chatId }),
        ]);
        if (!current) {return;}
        setSnapshot((previous) => ({
          chatId,
          native: native.status === 'fulfilled' && native.value.kind === 'interactions'
            ? native.value.interactions : previous?.chatId === chatId ? previous.native : [],
          product: product.status === 'fulfilled' && product.value.kind === 'product'
            ? product.value.interactions : previous?.chatId === chatId ? previous.product : [],
        }));
      } finally { running = false; }
    };
    const interval = window.setInterval(() => void update(), 2500);
    const initial = window.setTimeout(() => void update(), 160);
    return () => { current = false; window.clearTimeout(initial); window.clearInterval(interval); };
  }, [call, chatId, cursor, refresh]);

  useEffect(() => {
    if (!call || !chatId || !usageOpen) {return;}
    let current = true;
    const timer = window.setTimeout(() => {
      void call({ op: 'usage.get', chatId }).then((result) => {
        if (current && result.kind === 'usage') {setUsage({ chatId, result: result.usage });}
      }).catch(() => { if (current) {setUsage(null);} });
    }, 250);
    return () => { current = false; window.clearTimeout(timer); };
  }, [call, chatId, cursor, usageOpen]);

  useEffect(() => {
    if (!call || !chatId || !skillsOpen) {return;}
    let current = true;
    void call({ op: 'skills.list', chatId }).then((result) => {
      if (current && result.kind === 'skills') {setSkills({ chatId, rows: result.skills });}
    }).catch(() => {
      if (current) {setError({ chatId, message: 'Could not load skills.' });}
    });
    return () => { current = false; };
  }, [call, chatId, refresh, skillsOpen]);

  if (!call || !chatId) {
    return <BbTurnContext.Provider value={noControls}>{children(null)}</BbTurnContext.Provider>;
  }
  const state = snapshot?.chatId === chatId ? snapshot : null;
  const rows = skills?.chatId === chatId ? skills.rows : [];
  const currentUsage = usage?.chatId === chatId ? usage.result : null;

  const act = async (id: string, request: BbCapabilityRequest) => {
    setBusy(id);
    setError(null);
    try {
      const result = await call(request);
      if (request.op === 'skills.get' && result.kind === 'skill') {setDetails({ chatId, id, content: result.content });}
      else if (result.kind === 'ok') {setRefresh((value) => value + 1);}
    } catch {
      setError({ chatId, message: 'Could not complete this request. Try again.' });
      setRefresh((value) => value + 1);
    } finally { setBusy(null); }
  };

  const renderNative = (part: BbNativeInteraction) => part.kind === 'question'
    ? <QuestionCard key={part.id} part={part} busy={busy !== null}
        send={(answers) => void act(part.id, { op: 'interactions.answer', chatId, interactionId: part.id, answers })} />
    : (
      <article className="kb-perm" key={part.id} aria-label={approvalTitle[part.subject]}>
        <b>{approvalTitle[part.subject]}</b>
        {part.detail && <pre className="kb-perm__text">{part.detail}</pre>}
        {part.reason && part.reason !== part.detail && <p className="kb-perm__note">{part.reason}</p>}
        <div className="kb-perm__foot" role="group" aria-label="Decision">
          {part.decisions.map((decision) => <Button key={decision} size="sm" disabled={busy !== null}
            variant={decision === 'allow_once' ? 'fill' : undefined}
            onClick={() => void act(part.id, { op: 'interactions.resolve', chatId, interactionId: part.id, decision })}>
            {decision === 'allow_once' ? 'Allow once' : 'Deny'}
          </Button>)}
        </div>
      </article>
    );

  // Pending requests can arrive before their matching work or assistant row. Keep one
  // actionable copy and move it to its verified position as the timeline catches up.
  const assistant = new Map(messages.filter(({ role }) => role === 'assistant').map((message) => [message.id, message]));
  const anchors = state?.native.map((part) => {
    const message = part.messageId ? assistant.get(part.messageId) : undefined;
    const itemId = message && part.itemId && message.parts.some((tool) => tool.type === 'tool' && tool.call_id === part.itemId)
      ? part.itemId : null;
    return { part, messageId: message?.id ?? null, itemId };
  }) ?? [];
  const renderAt: TurnControls = (messageId, itemId) => anchors.flatMap((anchor) =>
    anchor.messageId === messageId && anchor.itemId === itemId ? [renderNative(anchor.part)] : []);

  const panel = (
    <section className="kb-chat-capabilities" aria-label="Agent controls">
      {renderAt(null, null)}
      {state?.product.map((part) => part.wikiFix ? (
        <section className="kb-wikifix" key={part.id} aria-label={part.title}>
          <div className="kb-wikifix__head"><span>Wiki</span>{part.title}</div>
          <p className="kb-wikifix__why">{part.wikiFix.reason}</p>
          <div className="kb-wikifix__diff" role="group" aria-label="Before and after">
            <div className="kb-wikifix__was"><span className="kb-visually-hidden">Was</span><del>{part.wikiFix.before}</del></div>
            <div className="kb-wikifix__now"><span className="kb-visually-hidden">Now</span><ins>{part.wikiFix.after}</ins></div>
          </div>
          <div className="kb-wikifix__foot">
            {part.decisions.map((decision) => <Button key={decision} size="sm" disabled={busy !== null}
              variant={decision === 'allow' ? 'fill' : undefined}
              onClick={() => void act(part.id, { op: 'product.decide', chatId, interactionId: part.id, decision })}>
              {decision === 'allow' ? 'Apply' : decision === 'allow_chat' ? 'Allow in this chat' : 'Not now'}
            </Button>)}
            {part.effect === 'applied' && <span role="status">Fixed in Wiki</span>}
            {part.effect === 'failed' && <span role="status">The reviewed paragraph changed.</span>}
            {part.status === 'cancelled' && <span role="status">This review expired.</span>}
            {part.status === 'denied' && <span role="status">Denied</span>}
          </div>
        </section>
      ) : (
        <article className="kb-perm" key={part.id} aria-label={part.title}>
          <b>{part.title}</b>
          {part.detail && <p className="kb-perm__text">{part.detail}</p>}
          <p role="status">{part.effect === 'applied' && part.status === 'allowed' ? 'Applied'
            : part.effect === 'failed' ? 'Could not apply' : productState[part.status]}</p>
          {part.status === 'pending' && <div className="kb-perm__foot" role="group" aria-label="Decision">
            {part.decisions.map((decision) => <Button key={decision} size="sm" disabled={busy !== null}
              onClick={() => void act(part.id, { op: 'product.decide', chatId, interactionId: part.id, decision })}>
              {decision === 'allow_chat' ? 'Allow in this chat' : decision === 'allow' ? 'Allow once' : 'Deny'}
            </Button>)}
          </div>}
          {part.undoable && part.effect === 'applied' && part.status === 'allowed'
            && <Button size="sm" disabled={busy !== null}
              onClick={() => void act(part.id, { op: 'product.undo', chatId, interactionId: part.id })}>Undo</Button>}
        </article>
      ))}
      {hasWorkspaceArtifacts && <Button size="sm" disabled={busy !== null}
        onClick={() => void act('workspace-artifact', { op: 'artifacts.save', chatId })}>Save workspace result</Button>}
      <details onToggle={(event) => setUsageOpen(event.currentTarget.open)}>
        <summary>Usage</summary>
        <p>Context {currentUsage?.context ? number(currentUsage.context.usedTokens) + ' / ' + number(currentUsage.context.windowTokens) : 'not reported'}</p>
        {onBranch && currentUsage?.context && currentUsage.context.windowTokens > 0 &&
          currentUsage.context.usedTokens >= 0.8 * currentUsage.context.windowTokens &&
          <p>Almost full. A branch starts fresh and keeps this chat. <Button size="sm" onClick={onBranch}>Branch</Button></p>}
        <UsageCounts label="Total" counts={currentUsage?.total ?? null} />
        <UsageCounts label="Last" counts={currentUsage?.last ?? null} />
      </details>
      <details onToggle={(event) => setSkillsOpen(event.currentTarget.open)}>
        <summary>Skills</summary>
        {skills?.chatId === chatId && rows.length === 0 && <p>No skills reported.</p>}
        {rows.map((skill) => (
          <article key={skill.id}>
            <b>{skill.name}</b>
            {skill.description && <p>{skill.description}</p>}
            <Button size="sm" disabled={busy !== null}
              onClick={() => void act(skill.id, { op: 'skills.get', chatId, skillId: skill.id })}>View</Button>
            {skill.enabled !== null && <Button size="sm" disabled={busy !== null}
              onClick={() => void act(skill.id, { op: 'skills.setEnabled', chatId, skillId: skill.id, enabled: !skill.enabled })}>
              {skill.enabled ? 'Disable' : 'Enable'}
            </Button>}
            {skill.command && onUseSkill && <Button size="sm" onClick={() => {
              if (skill.command) { onUseSkill(skill.command); }
            }}>
              {skill.command}
            </Button>}
            {details?.chatId === chatId && details.id === skill.id && <pre>{details.content}</pre>}
          </article>
        ))}
      </details>
      {error?.chatId === chatId && <p className="kb-inline-error" role="alert">{error.message}</p>}
    </section>
  );
  return <BbTurnContext.Provider value={renderAt}>{children(panel)}</BbTurnContext.Provider>;
}
