import { useEffect, useRef, useState } from 'react';
import { m } from 'motion/react';
import type { KbAgent, KbMessage } from '../../api/kb/types.gen';
import { Button, Icon, IconButton, Popover } from '../ui';
import { SPRING_SMALL } from '../ui/motion';
import { errorText } from '../api/client';
import { useServices } from '../state/context';
import { partsOf } from '../api/permissions';
import { chatWebSearch, decideWebSearch, revokeChatWebSearch } from '../api/webSearch';
import { useAddWebPage } from '../cite/useAddWebPage';
import type { KbChatWebSearch, KbWebDecision, KbWebLink, KbWebSearchPart } from '../api/webSearch';
import { agentName } from './permission';
import { searchEverywhereOnce } from '../api/searchRules';
import { sitesShort } from '../searchRules/sites';
import { searchRulesChanged, useChatSearchRules } from '../searchRules/ChatSearchPanel';
import { hasYear, QueryWithYears } from '../searchRules/TimeWindow';
import { StippleGlobe, StippleRing } from '../fx/stipple/StippleWork';
import { Elapsed, formatSeconds } from './ThoughtLine';

/**
 * W-2: an agent's own web search in the chat. Pending, it shows the exact query — the only thing that
 * leaves SKAZ for the search — with Deny / Allow in this chat / Allow once. W-3b: Codex, Hermes and
 * OpenCode ask through SKAZ's tool; the card names the agent whose own search runs it in a clean run. Decided, it folds into one
 * line; the links it found are listed apart from the material citations, each with «Add to wiki».
 */
export function WebSearchCard({ chatId, part, working }: { chatId: string; part: KbWebSearchPart; working?: boolean }) {
  if (part.status === 'pending') { return <WebSearchRequest chatId={chatId} part={part} />; }
  // Legacy has no observed outcome; a finished answer cannot keep an old running checkpoint alive.
  const execution = part.execution === undefined || (working === false && (part.execution === 'running' || part.execution === null))
    ? 'unknown' : part.execution;
  return <WebSearchOutcome chatId={chatId} part={{ ...part, execution }} />;
}

const ONLY_QUERY = 'Only this query is sent — nothing else from the chat or your library.';
const BROWSER_QUERY = 'SKAZ’s background browser sends the search terms directly to the site in brackets. No other chat or library content is sent.';
const SCIENCE_QUERY = 'SKAZ sends the search terms directly to the research index shown in brackets. No other chat or library content is sent.';
/** Claude Code's search runs inside Anthropic's search model (`max_uses: 8`), which may refine the approved query. */
const CLAUDE_REPHRASES = 'Claude may rephrase it for up to 8 searches; nothing else from the chat or your library is sent.';
/** W-3b: Codex's model writes its own web_search calls from the one message holding the query. */
const CODEX_REPHRASES = 'Codex may rephrase it for its searches; nothing else from the chat or your library is sent.';

/** What the approval card says leaves SKAZ for the search of this engine — the one that runs it (decision 8, 2026-10-21). */
export const searchScopeNote = (engine: KbWebSearchPart['engine']): string =>
  (engine === 'claude_code' ? CLAUDE_REPHRASES : engine === 'codex' ? CODEX_REPHRASES : ONLY_QUERY);

/** W-3b: `skaz_web_search` queries run in another agent's own search, in a run that gets only the query. */
const searcherLine = (part: KbWebSearchPart): string | null =>
  (part.searcher && !part.science && !part.browser ? `Searched by ${agentName(part.searcher)} in a separate run that gets only this query.` : null);

function WebSearchRequest({ chatId, part }: { chatId: string; part: KbWebSearchPart }) {
  const { client, chats } = useServices();
  const [busy, setBusy] = useState<KbWebDecision | null>(null);
  const [error, setError] = useState<string | null>(null);
  const name = `${agentName(part.engine)} wants to search ${part.science ? 'a research index' : 'the web'}`;

  const send = async (decision: KbWebDecision) => {
    if (busy) { return; }
    setBusy(decision);
    setError(null);
    try {
      chats.getState().applyPart(chatId, await decideWebSearch(client, part.id, decision));
      if (decision === 'allow_chat') { searchRulesChanged(chatId); }
    } catch (error_) {
      setError(errorText(error_));
    } finally {
      setBusy(null);
    }
  };

  return (
    <m.section className="kb-perm kb-web" aria-label={name} tabIndex={0}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget || event.repeat || event.altKey || event.metaKey || event.ctrlKey) { return; }
        if (event.key === 'Enter' || event.key.toLowerCase() === 'n') {
          event.preventDefault();
          void send(event.key === 'Enter' ? 'allow' : 'deny');
        }
      }}>
      <header className="kb-perm__head">
        <small>Needs your decision</small>
        <b>{part.science ? 'Search a research index?' : 'Search the web?'}</b>
      </header>
      <div className="kb-perm__body kb-web__body">
        <p>{part.reason || name}</p>
        <p className="kb-web__query" aria-label="Search query"><QueryWithYears query={part.query} /></p>
        <RulesLine part={part} />
        <Domains part={part} />
        {searcherLine(part) && <p className="kb-perm__note">{searcherLine(part)}</p>}
        <p className="kb-perm__note">{part.science ? SCIENCE_QUERY : part.browser ? BROWSER_QUERY : searchScopeNote(part.searcher ?? part.engine)}</p>
      </div>
      <div className="kb-perm__foot" role="group" aria-label="Decision">
        <Button variant="quiet" size="sm" aria-keyshortcuts="N" busy={busy === 'deny'} disabled={!!busy} onClick={() => void send('deny')}>Deny</Button>
        <span className="kb-perm__spacer" />
        <Button size="sm" busy={busy === 'allow_chat'} disabled={!!busy} onClick={() => void send('allow_chat')}>Allow in this chat</Button>
        <Button feedback aria-keyshortcuts="Enter" size="sm" variant="fill" busy={busy === 'allow'} disabled={!!busy} onClick={() => void send('allow')}>Allow once</Button>
      </div>
      {error && <p className="kb-inline-error kb-perm__error" role="alert">{error}</p>}
    </m.section>
  );
}

/** N7: the user's rules in force for this query and where they come from (this chat / Settings). */
function RulesLine({ part }: { part: KbWebSearchPart }) {
  const rules = part.rules;
  if (!rules) { return null; }
  const from = rules.origin === 'chat' ? 'this chat' : 'Settings';
  return (
    <p className="kb-web__rules" aria-label="Search rules">
      {rules.only.length > 0 && <span><b>Only:</b> {sitesShort(rules.only, 2)}</span>}
      {rules.everywhere_once && <span><b>Everywhere once</b> (your click)</span>}
      {rules.prefer.length > 0 && <span><b>Prefer:</b> {sitesShort(rules.prefer, 2)}</span>}
      {rules.never.length > 0 && <span><b>Never:</b> {sitesShort(rules.never)}</span>}
      <span>· {from}</span>
    </p>
  );
}

/** The domain filters sent with the query: with the user's rules, only what the agent added itself. */
function Domains({ part }: { part: KbWebSearchPart }) {
  if (part.rules) {
    const ruled = new Set([...part.rules.never, ...part.rules.only]);
    const extra = [...part.allowed_domains, ...part.blocked_domains].filter((d) => !ruled.has(d));
    return extra.length ? <p className="kb-web__domains">The agent also asked: {extra.join(', ')}</p> : null;
  }
  if (part.allowed_domains.length) { return <p className="kb-web__domains">Only these sites: {part.allowed_domains.join(', ')}</p>; }
  if (part.blocked_domains.length) { return <p className="kb-web__domains">Not these sites: {part.blocked_domains.join(', ')}</p>; }
  return null;
}

function outcomeState(part: KbWebSearchPart) {
  if (part.status === 'allowed') {
    const target = part.science ? 'a research index' : 'the web';
    if (part.execution === 'done') { return { state: `Searched ${target}${part.auto ? ' · allowed in this chat' : ''}`, detail: null }; }
    if (part.execution === 'running') { return { state: `Searching ${target}…`, detail: null }; }
    if (part.execution === 'error') { return { state: 'Search failed', detail: null }; }
    if (part.execution === 'stopped') { return { state: 'Search stopped', detail: null }; }
    if (part.execution === null) { return { state: 'Search approved', detail: 'Not started' }; }
    return { state: 'Search result unknown', detail: null };
  }
  if (part.status === 'denied' && part.auto) { return { state: 'Search blocked by your rules', detail: 'Nothing was sent' }; }
  if (part.status === 'denied') { return { state: 'Search denied', detail: 'Nothing was sent' }; }
  return { state: 'Search cancelled', detail: 'Nothing was sent' };
}

/** Web results v1 «Folded line + quiet rows» (2026-10-21): this many rows show before «Show N more». */
const FIRST_LINKS = 5;

/**
 * What happened to the hidden links, true per path (Q1 n78 H-2): through `skaz_web_search` SKAZ removes
 * them before the agent gets the result; Claude Code's own search hands its results to the model first,
 * so SKAZ could only keep them off this card.
 */
export const hiddenLead = (part: Pick<KbWebSearchPart, 'searcher' | 'browser' | 'science'>): string =>
  (part.browser || part.science || part.searcher
    ? 'SKAZ removed these links before the agent got the results:'
    : 'Hidden on this card only. Claude’s own search returned them to the agent before SKAZ could filter them:');

/** N7: «N hidden by your rules» — which sites, on click. Hidden links are only counted, never shown. */
function HiddenByRules({ part }: { part: KbWebSearchPart }) {
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLButtonElement | null>(null);
  const total = (part.hidden ?? []).reduce((n, h) => n + h.count, 0);
  if (!total) { return null; }
  return (
    <>
      <button ref={anchor} type="button" className="kb-web-hidden" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        · {total} hidden by your rules
      </button>
      <Popover open={open} onClose={() => setOpen(false)} anchorRef={anchor} label="Links hidden by your rules" placement="bottom-start" width={260}>
        <div className="kb-web-hidden-pop">
          <p className="kb-muted">{hiddenLead(part)}</p>
          <ul>{(part.hidden ?? []).map((h) => <li key={h.site}>{h.site}{h.count > 1 ? ` · ${h.count}` : ''}</li>)}</ul>
        </div>
      </Popover>
    </>
  );
}

/** N7: «only these sites» found nothing — searching everywhere is the user's click, once; Never stays. */
function EverywhereOnce({ chatId, part }: { chatId: string; part: KbWebSearchPart }) {
  const { client } = useServices();
  const [state, setState] = useState<'idle' | 'busy' | 'done'>('idle');
  const [error, setError] = useState<string | null>(null);
  // Q1 n78 L-7: also on a search the rules blocked outright (every site asked was outside them).
  const nothing = (part.status === 'allowed' && part.execution === 'done' && part.links.length === 0)
    || (part.status === 'denied' && part.auto);
  if (!nothing) { return null; }
  if (part.rules?.only_empty) {
    return <p className="kb-spanel__note">The allowed list is empty. Add a site in the chat’s search rules to enable web search.</p>;
  }
  if (!part.rules?.only.length) { return null; }
  const lift = async () => {
    setState('busy');
    setError(null);
    try {
      await searchEverywhereOnce(client, chatId);
      setState('done');
    } catch (error_) {
      setError(errorText(error_));
      setState('idle');
    }
  };
  return (
    <div className="kb-web-once" role="group" aria-label="Nothing on the allowed sites">
      <p>Only these sites are allowed in this chat. Blocked sites stay blocked.</p>
      {state === 'done'
        ? <p role="status">The next search in this chat looks everywhere, once. Ask again.</p>
        : <Button size="sm" icon="search" busy={state === 'busy'} disabled={state === 'busy'} onClick={() => void lift()}>Search everywhere once</Button>}
      {error && <p className="kb-inline-error kb-inline-error--flat" role="alert">{error}</p>}
    </div>
  );
}

function WebTime({ part }: { part: KbWebSearchPart }) {
  const from = Date.parse(part.started_at ?? '');
  if (part.execution === 'running' && Number.isFinite(from)) { return <Elapsed className="kb-web__time" from={from} />; }
  if (['done', 'error', 'stopped'].includes(part.execution ?? '') && part.duration_ms !== null && part.duration_ms !== undefined
    && Number.isFinite(part.duration_ms) && part.duration_ms >= 0) {
    return <span className="kb-web__time">{formatSeconds(part.duration_ms / 1000)}</span>;
  }
  return null;
}

function WebSearchOutcome({ chatId, part }: { chatId: string; part: KbWebSearchPart }) {
  const { state, detail } = outcomeState(part);
  const icon = part.status === 'allowed' ? 'web' : part.status === 'denied' ? 'denied' : 'cancelled';
  const [open, setOpen] = useState(false);
  const [all, setAll] = useState(false);
  const count = part.links.length;
  const label = `${state}: ${part.query}`;
  const running = part.execution === 'running';
  const done = part.execution === 'done';
  const error = part.execution === 'error';
  const mark = running || done ? <StippleGlobe complete={done} /> : <Icon name={error ? 'warning' : icon} size={15} />;
  const completion = done ? <span className="kb-web__completion">Done</span> : null;
  const failure = error ? <p className="kb-inline-error kb-inline-error--flat" role="alert">
    {part.science ? 'The research index could not complete this search. Try again or choose another index.'
      : part.browser ? 'The browser could not complete this search. Try another site.'
      : part.execution_error ?? 'Web search could not be completed. Check the search agent and try again.'}
  </p> : null;
  if (count > 0) {
    const shown = all ? part.links : part.links.slice(0, FIRST_LINKS);
    return (
      <m.div className="kb-web-done kb-web-done--links" data-status={part.status} role="group" aria-label={label}
        initial={{ opacity: 0 }} animate={{ opacity: 1, transition: SPRING_SMALL }}>
        <div className="kb-web-fold-row">
        {mark}
        <button type="button" className="kb-web-fold" aria-expanded={open} onClick={() => setOpen((v) => !v)}
          aria-label={`${state} · ${part.query} · ${count} ${count === 1 ? 'link' : 'links'}`}>
          <b role={running ? 'status' : undefined}>{state}</b>
          <span className="kb-web-fold__query" title={part.query}>{part.query}</span>
          <span className="kb-web-fold__count">· {count} {count === 1 ? 'link' : 'links'}</span>
          {completion}<WebTime part={part} />
          <Icon name={open ? 'chevronUp' : 'chevronDown'} size={12} />
        </button>
        <HiddenByRules part={part} />
        </div>
        {failure}
        {open && (
          <ul className="kb-web__links" aria-label="From the web">
            {shown.map((link) => <WebLinkRow key={link.url} link={link} undated={hasYear(part.query)} />)}
            {!all && count > FIRST_LINKS && (
              <li className="kb-web__more-row">
                <button type="button" className="kb-web__more" onClick={() => setAll(true)}>Show {count - FIRST_LINKS} more</button>
              </li>
            )}
          </ul>
        )}
      </m.div>
    );
  }
  return (
    <m.div className="kb-perm-done kb-web-done" data-status={part.status} role="group" aria-label={label}
      initial={{ opacity: 0 }} animate={{ opacity: 1, transition: SPRING_SMALL }}>
      <div className="kb-perm-done__row">
        {mark}
        <b role={running ? 'status' : undefined}>{state}</b>
        <span className="kb-perm-done__line" title={part.query}>{part.query}</span>
        {detail && <span className="kb-perm-done__detail">{detail}</span>}
        {completion}<WebTime part={part} />
        {done && <span className="kb-perm-done__detail">{part.rules?.only.length ? '0 links on allowed sites' : '0 links'}</span>}
        <HiddenByRules part={part} />
      </div>
      {failure}
      <EverywhereOnce chatId={chatId} part={part} />
    </m.div>
  );
}

/** One web result: title · site on one quiet line; «Add to wiki» is an icon shown on hover/focus. */
function WebLinkRow({ link, undated = false }: { link: KbWebLink; undated?: boolean }) {
  const { state, error, add } = useAddWebPage(link.url);
  return (
    <li className="kb-web__link" data-state={error ? 'error' : state}>
      <div className="kb-web__row">
        <a className="kb-web__title" href={link.url} target="_blank" rel="noreferrer noopener" title={link.url}>{link.title}</a>
        <span className="kb-web__site">{link.site}</span>
        {/* N7-5: a time-bound search: links carry no date, so none is passed off as recent. */}
        {undated && <span className="kb-web__undated" title="Web results come without a date">date unknown</span>}
        <span className="kb-perm__spacer" />
        {state === 'added'
          ? <span className="kb-web__added" role="status" title="Added to the library — the wiki follows"><Icon name="check" size={13} />In library</span>
          : state === 'busy'
            ? <span className="kb-web__busy" role="status" aria-label="Adding to the library"><StippleRing className="kb-spinner kb-spinner--inline" /></span>
            : <IconButton icon="saveWiki" label="Add to wiki" size="sm" className="kb-web__add" onClick={() => void add()} />}
      </div>
      {error && (
        <p className="kb-web__error" role="alert">
          <Icon name="warning" size={13} />
          <span className="kb-web__error-text" title={error}>{error}</span>
          <button type="button" className="kb-web__retry" onClick={() => void add()}>Retry</button>
        </p>
      )}
    </li>
  );
}

/**
 * The chat header's chip while «Allow in this chat» holds for web search (W-2): it says so, shows
 * since when, and revokes it. The grant is read again whenever a search of this chat is decided.
 */
export function WebSearchChip({ chatId, messages }: { chatId: string; messages: ReadonlyArray<KbMessage> }) {
  const { client } = useServices();
  const [current, setGrant] = useState<{ chatId: string; value: KbChatWebSearch | null } | null>(null);
  const grant = current?.chatId === chatId ? current.value : null;
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const anchor = useRef<HTMLButtonElement | null>(null);
  // A revocable grant can come from either Focus or an approval in this chat.
  const [rules] = useChatSearchRules(chatId);
  const access = rules?.web_mode;
  const decided = messages.flatMap((msg) => partsOf(msg)).filter((p) => p.type === 'web_search' && p.status !== 'pending').length;

  useEffect(() => {
    if (!decided && access !== 'allow') { return undefined; }
    let live = true;
    chatWebSearch(client, chatId).then((value) => { if (live) { setGrant({ chatId, value }); } },
      () => { if (live) { setGrant({ chatId, value: null }); } });
    return () => { live = false; };
  }, [client, chatId, decided, access]);

  if (access === 'off' || !grant?.allowed) { return null; }
  const since = grant.granted_at ? new Date(grant.granted_at) : null;
  const when = since && !Number.isNaN(since.getTime())
    ? since.toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : null;

  const revoke = async () => {
    setBusy(true);
    setError(null);
    try {
      setGrant({ chatId, value: await revokeChatWebSearch(client, chatId) });
      searchRulesChanged(chatId);
      setOpen(false);
    } catch (error_) {
      setError(errorText(error_));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <button ref={anchor} type="button" className="kb-tag kb-tag--static kb-web-chip" aria-expanded={open}
        aria-label={`Web search allowed in this chat${when ? ` since ${when}` : ''}`} onClick={() => setOpen((v) => !v)}>
        <Icon name="web" size={12} />Web search allowed
      </button>
      <Popover open={open} onClose={() => setOpen(false)} anchorRef={anchor} label="Web search in this chat" placement="bottom-end" width={300}>
        <div className="kb-web-pop">
          <p>The agent searches the web in this chat without asking{when ? ` (allowed ${when})` : ''}. Each query still shows here, and only the query is sent.</p>
          <p className="kb-muted">Other chats and wiki jobs always ask.</p>
          {error && <p className="kb-inline-error kb-inline-error--flat" role="alert">{error}</p>}
          <Button size="sm" variant="danger" busy={busy} disabled={busy} onClick={() => void revoke()}>Stop allowing</Button>
        </div>
      </Popover>
    </>
  );
}

/** The agent card's line: each query is asked first, or why this agent has no web search (W-2, W-3b). */
export function WebSearchNote({ agent }: { agent: KbAgent }) {
  const web = agent.web_search;
  if (!web) { return null; }
  const text = !web.available ? `Web search: off. ${web.reason ?? ''}`.trim()
    : web.through ? `Web search: with your approval — each query is shown to you first, then searched by ${agentName(web.through)} in a separate run that gets only the query.`
      : 'Web search: asks you before each query; only the query is sent.';
  return <p className="kb-agentcard__note kb-web-note" role="note">{text}</p>;
}

/** A pending web search counts as «waiting for you» like a permission (composer hint). */
export const hasPendingWebSearch = (messages: ReadonlyArray<KbMessage>): boolean =>
  messages.some((msg) => partsOf(msg).some((p) => p.type === 'web_search' && p.status === 'pending'));

