import { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { AnimatePresence } from 'motion/react';
import type { KbMessage } from '../../api/kb/types.gen';
import type {
  BbCapabilityRequest, BbNativeAnswer, BbNativeInteraction, BbProductDecision, BbProductInteraction, BbResolvedApproval,
} from '../../api/bbCapabilities';
import { Button } from '../ui';
import { useServices } from '../state/context';
import { searchRulesChanged } from '../searchRules/ChatSearchPanel';
import { BbWebSearchApproval, BbWebSearchResult } from './webSearch';
import { QuestionCard } from './QuestionBlock';
import { AgentDecision, BbToolApprovals, DecisionRow } from './AgentDecision';

function WebNote({ part, allowedInChat }: { part: BbProductInteraction; allowedInChat: boolean }) {
  const [open, setOpen] = useState(false);
  const science = part.webSearch?.science ?? part.title === 'Search a research index';
  const query = part.webSearch?.query ?? (science ? part.detail?.replace(/^Send directly to the index /u, '') : part.detail);
  const links = part.webSearch?.links;
  const searched = part.status === 'allowed' && part.effect === 'applied';
  const label = searched ? science ? 'Searched a research index' : 'Searched the web'
    : part.status === 'denied' ? 'Search denied' : part.status === 'cancelled' ? 'Search cancelled'
      : part.effect === 'failed' ? 'Search did not complete' : 'Search approved';
  return <div className="x-note">
    <div className="x-note__l">
      <span className="x-note__k">Web</span>
      <span>{label}{query && `${searched ? ' for' : ''} «${query}»`}
        {searched && links && ` · ${links.length} ${links.length === 1 ? 'link' : 'links'}`}
        {searched && allowedInChat && ' · allowed in this chat'}
      </span>
      {searched && !!links?.length && <button type="button" className="x-note__a"
        aria-expanded={open} onClick={() => setOpen(!open)}>{open ? 'Hide' : 'Links'}</button>}
    </div>
    {open && searched && !!links?.length && <ul className="x-note__list" aria-label="From the web">
      {links.map((link) => <li key={link.url}>
        <a href={link.url} target="_blank" rel="noreferrer noopener">{link.title}</a> <span>{link.site}</span>
      </li>)}
    </ul>}
  </div>;
}

type TurnControls = (messageId: string | null, itemId: string | null) => ReactNode;
const noControls: TurnControls = () => null;
const BbTurnContext = createContext<TurnControls>(noControls);
const BbWebSearchContext = createContext<{ messageId: string; prompts: ReadonlyArray<ReactNode>; phase: string | null } | null>(null);

export function BbTurnControl({ messageId, itemId = null }: { messageId: string; itemId?: string | null }) {
  return useContext(BbTurnContext)(messageId, itemId);
}

export function useBbWebSearchPrompts(messageId: string): ReadonlyArray<ReactNode> {
  const prompt = useContext(BbWebSearchContext);
  return prompt?.messageId === messageId ? prompt.prompts : [];
}

export function useBbWebSearchPhase(messageId: string): string | null {
  const search = useContext(BbWebSearchContext);
  return search?.messageId === messageId ? search.phase : null;
}

interface Props {
  chatId: string | null;
  cursor: number | string | null;
  messages: ReadonlyArray<KbMessage>;
  children: (panel: ReactNode) => ReactNode;
  hasWorkspaceArtifacts?: boolean;
  agentName?: string;
}

type Snapshot = { chatId: string; native: ReadonlyArray<BbNativeInteraction>; product: ReadonlyArray<BbProductInteraction> };
interface ResolvedQuestion {
  part: Extract<BbNativeInteraction, { kind: 'question' }>;
  answers: ReadonlyArray<BbNativeAnswer>;
}
type NativeResult = (ResolvedQuestion | BbResolvedApproval) & { chatId: string };

function mergeResults(previous: Array<NativeResult>, chatId: string, received: ReadonlyArray<ResolvedQuestion | BbResolvedApproval>) {
  const ids = new Set(received.map(({ part }) => part.id));
  return [...received.map((r) => ({ ...r, chatId })), ...previous.filter((r) => r.chatId !== chatId || !ids.has(r.part.id))];
}

export function BbChatCapabilities({ chatId, cursor, messages, hasWorkspaceArtifacts, agentName, children }: Props) {
  const { bridge: { bbCapability: call } } = useServices();
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  // Join the authoritative lifecycle history with immediate confirmations. The
  // sequence belongs to this chat only and starts over on a renderer restart.
  const through = useRef<{ chatId: string; seq: number } | null>(null);
  const [results, setResults] = useState<Array<NativeResult>>([]);
  const [chatGrants, setChatGrants] = useState<Set<string>>(() => new Set());
  const resolved = useMemo(() => results.filter((r) => r.chatId === chatId), [results, chatId]);
  const approvals = useMemo(() => resolved.filter((r) => 'decision' in r), [resolved]);
  const [refresh, setRefresh] = useState(0);
  const [busy, setBusy] = useState<BbCapabilityRequest | null>(null);
  const [error, setError] = useState<{ chatId: string; id: string; message: string } | null>(null);
  useEffect(() => {
    if (!call || !chatId) {return;}
    let current = true;
    let running = false;
    const update = async () => {
      if (running) {return;}
      running = true;
      try {
        const afterSeq = through.current?.chatId === chatId ? through.current.seq : undefined;
        const [native, product] = await Promise.allSettled([
          call({ op: 'interactions.list', chatId, ...(afterSeq !== undefined && { afterSeq }) }), call({ op: 'product.list', chatId }),
        ]);
        if (!current) {return;}
        if (native.status === 'fulfilled' && native.value.kind === 'interactions') {
          const { resolved: history, throughSeq } = native.value;
          if (history?.length) { setResults((previous) => mergeResults(previous, chatId, history)); }
          if (throughSeq !== undefined) { through.current = { chatId, seq: throughSeq }; }
        }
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

  if (!call || !chatId) {
    return <BbTurnContext.Provider value={noControls}>{children(null)}</BbTurnContext.Provider>;
  }
  const state = snapshot?.chatId === chatId ? snapshot : null;
  const act = async (id: string, request: BbCapabilityRequest) => {
    setBusy(request);
    setError(null);
    try {
      const result = await call(request);
      const onceOnly = result.kind === 'toolGrantFailed' &&
        request.op === 'interactions.resolve' && request.decision === 'allow_chat';
      if (result.kind === 'ok' || onceOnly) {
        if (onceOnly) {
          setError({chatId, id, message: document.documentElement.lang.toLowerCase().startsWith('ru')
            ? 'Разрешено один раз. SKAZ не удалось сохранить разрешение для следующих запросов.'
            : 'Allowed once. SKAZ could not save this permission for future requests.'});
        }
        if (request.op === 'product.decide' && request.decision === 'allow_chat') {
          setChatGrants((previous) => new Set(previous).add(`${chatId}:${id}`));
          searchRulesChanged(chatId);
        }
        if (request.op === 'interactions.resolve' || request.op === 'interactions.answer') {
          const part = state?.native.find((item) => item.id === id);
          if (part?.kind === 'approval' && request.op === 'interactions.resolve') {
            setResults((previous) => mergeResults(previous, chatId, [{ part, decision: onceOnly ? 'allow_once' : request.decision }]));
          } else if (part?.kind === 'question' && request.op === 'interactions.answer') {
            setResults((previous) => mergeResults(previous, chatId, [{ part, answers: request.answers }]));
          }
        }
        setRefresh((value) => value + 1);
      }
    } catch {
      setError({ chatId, id, message: 'Could not complete this request. Try again.' });
      setRefresh((value) => value + 1);
    } finally { setBusy(null); }
  };

  // Pending requests may arrive before the assistant row and, later, its tool.
  // Move the sole actionable copy only when the exact anchor exists.
  const assistant = new Map(messages.filter(({ role }) => role === 'assistant').map((message) => [message.id, message]));
  const byId = new Map(resolved.map((r) => [r.part.id, r]));
  // Older turns can be paged out. Only truly thread-scoped history belongs under
  // the last answer. A turn-scoped decision appears when its answer is loaded.
  const visible = resolved.filter(({ part }) => !part.messageId || assistant.has(part.messageId));
  const native = [...(state?.native ?? []).filter((part) => !byId.has(part.id)), ...visible.map((r) => r.part)];
  const anchors = native.map((part) => {
    const message = part.messageId ? assistant.get(part.messageId) : undefined;
    const itemId = message && part.itemId && message.parts.some((tool) => tool.type === 'tool' && tool.call_id === part.itemId)
      ? part.itemId : null;
    return { part, messageId: message?.id ?? null, itemId };
  });
  const activeDecision = busy && (busy.op === 'interactions.resolve' || busy.op === 'product.decide') ? busy : null;
  const renderAt: TurnControls = (messageId, itemId) => {
    if (!anchors.length) { return null; }
    const here = anchors.filter((anchor) => anchor.messageId === messageId && anchor.itemId === itemId);
    if (!here.length) { return null; }
    return <AnimatePresence>
      {here.map(({ part }) => {
        const result = byId.get(part.id);
        if (part.kind === 'question') {
          return <QuestionCard key={part.id} agentName={agentName} part={part} busy={busy !== null}
            answers={result && 'answers' in result ? result.answers : undefined}
            send={(answers) => void act(part.id, { op: 'interactions.answer', chatId, interactionId: part.id, answers })} />;
        }
        if (result && 'decision' in result) {
          return itemId ? null : <DecisionRow key={part.id + ':done'} part={part} decision={result.decision} />;
        }
        return <AgentDecision key={part.id} part={part} loose={!messageId} blocked={busy !== null}
          busy={activeDecision?.interactionId === part.id ? activeDecision.decision : null}
          decide={(decision) => {
            if (decision !== 'allow' && part.decisions.includes(decision)) {
              void act(part.id, { op: 'interactions.resolve', chatId, interactionId: part.id, decision });
            }
          }} />;
      })}
    </AnimatePresence>;
  };

  const searchIds = new Set(messages.flatMap((message) => message.parts.flatMap((part) => part.type === 'web_search' ? [part.id] : [])));
  const searches = state?.product.filter((part) => part.kind === 'web_search' && !searchIds.has(part.id)) ?? [];
  const activeAnswer = [...assistant.values()].filter((message) => message.state === 'streaming').at(-1);
  const pending = searches.filter((part) => part.status === 'pending');
  const running = searches.find((part) => part.status === 'allowed' && part.effect === 'pending');
  const phase = running ? (running.webSearch?.science ?? running.title === 'Search a research index'
    ? 'Searching a research index' : 'Searching the web') : null;
  const prompts = pending.map((part) => <BbWebSearchApproval key={part.id} part={part}
    blocked={busy !== null} busy={busy?.op === 'product.decide' && busy.interactionId === part.id ? busy.decision : null}
    error={error?.chatId === chatId && error.id === part.id ? error.message : null}
    decide={(decision) => void act(part.id, { op: 'product.decide', chatId, interactionId: part.id, decision })} />);

  const allowedInChat = (part: BbProductInteraction) =>
    part.mcp?.scope === 'chat' || part.auto === true || chatGrants.has(`${chatId}:${part.id}`);
  const product = (part: BbProductInteraction) => {
    if (part.status === 'pending') {
      return <AgentDecision key={part.id} part={part} loose blocked={busy !== null}
        busy={activeDecision?.interactionId === part.id ? activeDecision.decision : null}
        decide={(decision) => {
          if (decision !== 'allow_once') {
            void act(part.id, { op: 'product.decide', chatId, interactionId: part.id, decision });
          }
        }} />;
    }
    const decision: BbProductDecision | undefined = part.status === 'denied' ? 'deny'
      : part.status !== 'allowed' ? undefined : allowedInChat(part) ? 'allow_chat' : 'allow';
    return <DecisionRow key={part.id + ':done'} part={part} decision={decision}>
      {part.undoable && part.effect === 'applied' && part.status === 'allowed'
        && <button type="button" className="x-note__a" disabled={busy !== null}
          onClick={() => void act(part.id, { op: 'product.undo', chatId, interactionId: part.id })}>Undo</button>}
    </DecisionRow>;
  };

  const panel = (
    <>
      {renderAt(null, null)}
      {!activeAnswer && <AnimatePresence>{prompts}</AnimatePresence>}
      {searches.filter((part) => part.status !== 'pending' && !(activeAnswer && part === running))
        .map((part) => part.effect === 'pending'
          ? <BbWebSearchResult key={part.id} part={part} />
          : <WebNote key={part.id} part={part} allowedInChat={allowedInChat(part)} />)}
      <AnimatePresence>
      {state?.product.filter((part) => part.kind !== 'web_search').map((part) => part.wikiFix ? (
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
      ) : product(part))}
      </AnimatePresence>
      {hasWorkspaceArtifacts && <div className="x-note">
        <div className="x-note__l">
          <span className="x-note__k">Files</span><span>Choose a result from the agent’s workspace</span>
          <button type="button" className="x-note__a" disabled={busy !== null}
            onClick={() => void act('workspace-artifact', { op: 'artifacts.save', chatId })}>Save a copy…</button>
        </div>
      </div>}
      {error?.chatId === chatId && !pending.some((part) => part.id === error.id)
        && <p className="kb-msg__note" role="alert">{error.message}</p>}
    </>
  );
  return <BbTurnContext.Provider value={renderAt}>
    <BbToolApprovals.Provider value={approvals}>
      <BbWebSearchContext.Provider value={activeAnswer ? { messageId: activeAnswer.id, prompts, phase } : null}>
        {children(panel)}
      </BbWebSearchContext.Provider>
    </BbToolApprovals.Provider>
  </BbTurnContext.Provider>;
}
