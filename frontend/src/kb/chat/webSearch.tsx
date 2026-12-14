import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { m, useIsPresent } from 'motion/react';
import type { BbProductInteraction } from '../../api/bbCapabilities';
import type { KbAgent, KbMessage } from '../../api/kb/types.gen';
import { Button, Icon, IconButton, Popover } from '../ui';
import { SPRING_SMALL } from '../ui/motion';
import { useReducedMotion } from '../ui/motionLevel';
import { PaperIcon } from '../paper/Icon';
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
import './webSearch.css';

/**
 * W-2: an agent's own web search in the chat. Pending, it shows the exact query — the only thing that
 * leaves SKAZ for the search — with Deny / Allow in this chat / Allow once. W-3b: Codex, Hermes and
 * OpenCode ask through SKAZ's tool; the card names the agent whose own search runs it in a clean run. Decided, it folds into one
 * line; the links it found are listed apart from the material citations, each with «Add to wiki».
 */
export function WebSearchCard({ chatId, part, working, inTrace = false }: {
  chatId: string; part: KbWebSearchPart; working?: boolean; inTrace?: boolean;
}) {
  if (part.status === 'pending') { return <WebSearchRequest chatId={chatId} part={part} />; }
  // Legacy has no observed outcome; a finished answer cannot keep an old running checkpoint alive.
  const execution = part.execution === undefined || (working === false && (part.execution === 'running' || part.execution === null))
    ? 'unknown' : part.execution;
  return <WebSearchOutcome chatId={chatId} part={{ ...part, execution }} inTrace={inTrace} />;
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
const searcherLine = (part: Pick<KbWebSearchPart, 'searcher' | 'science' | 'browser'>): string | null =>
  (part.searcher && !part.science && !part.browser ? `Searched by ${agentName(part.searcher)} in a separate run that gets only this query.` : null);

const approvalNote = (part: Pick<KbWebSearchPart, 'engine' | 'searcher' | 'science' | 'browser'>): string =>
  (part.science ? SCIENCE_QUERY : part.browser ? BROWSER_QUERY : searchScopeNote(part.searcher ?? part.engine));

type DecisionProps = {
  busy: KbWebDecision | null; blocked?: boolean; error: string | null; decide: (decision: KbWebDecision) => void;
};

function WebSearchRequest({ chatId, part }: { chatId: string; part: KbWebSearchPart }) {
  const { client, chats } = useServices();
  const [busy, setBusy] = useState<KbWebDecision | null>(null);
  const [error, setError] = useState<string | null>(null);
  const name = `${agentName(part.engine)} wants to search ${part.science ? 'a research index' : 'the web'}`;
  const searcher = searcherLine(part);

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

  return <SearchApproval label={name} reason={part.reason || name} query={part.query} science={part.science}
    note={approvalNote(part)} choices={['deny', 'allow_chat', 'allow']} busy={busy} error={error} decide={(value) => void send(value)}>
    {searcher && <small className="perm__note">{searcher}</small>}
    <RulesLine part={part} />
    <Domains part={part} />
  </SearchApproval>;
}

export function BbWebSearchApproval({ part, ...decision }: { part: BbProductInteraction } & DecisionProps) {
  const search = part.webSearch;
  const science = search?.science ?? part.title === 'Search a research index';
  const query = search?.query ?? (science ? part.detail?.replace(/^Send directly to the index /u, '') : part.detail);
  const searcher = search && searcherLine(search);
  const name = search ? `${agentName(search.engine)} wants to search ${science ? 'a research index' : 'the web'}` : part.title;
  return <SearchApproval label={name} reason={search ? name : undefined} query={query} science={science}
    choices={part.decisions} note={search ? approvalNote(search) : science ? SCIENCE_QUERY : 'The search uses the query shown here.'} {...decision}>
    {searcher && <small className="perm__note">{searcher}</small>}
  </SearchApproval>;
}

export function BbWebSearchResult({ part }: { part: BbProductInteraction }) {
  const science = part.webSearch?.science ?? part.title === 'Search a research index';
  const query = part.webSearch?.query ?? (science ? part.detail?.replace(/^Send directly to the index /u, '') : part.detail);
  const target = science ? 'a research index' : 'the web';
  const running = part.status === 'allowed' && part.effect === 'pending';
  const done = part.status === 'allowed' && part.effect === 'applied';
  const error = part.status === 'allowed' && part.effect === 'failed';
  const label = running ? `Searching ${target}` : done ? `Searched ${target} for`
    : error ? 'Search did not complete' : part.status === 'denied' ? 'Search denied'
      : part.status === 'cancelled' ? 'Search cancelled' : 'Search approved';
  return <div className="call" data-state={running ? 'run' : error ? 'error' : 'ok'}>
    <span className="call__ic"><PaperIcon name={running ? 'loader-circle' : 'globe'} className={running ? 'spin' : undefined} /></span>
    <span className="call__lb"><span role={running ? 'status' : undefined}>{label}</span>{query && <> <q>{query}</q></>}</span>
  </div>;
}

const APPROVAL_ACTIONS = [
  { value: 'deny', label: 'Deny', style: 'ghost', shortcut: 'N', badge: 'N' },
  { value: 'allow_chat', label: 'Allow in this chat', style: 'line' },
  { value: 'allow', label: 'Allow once', style: 'fill', shortcut: 'Enter', badge: '↵' },
] as const;

function SearchApproval({ label, reason, query, science, note, choices, busy, blocked, error, decide, children }: {
  label: string; reason?: string; query?: string | null; science?: boolean; note: string;
  choices: ReadonlyArray<KbWebDecision>; children?: ReactNode;
} & DecisionProps) {
  const present = useIsPresent();
  const still = useReducedMotion();
  const disabled = blocked || !!busy || !present;
  return (
    <m.section className="perm perm--search" aria-label={label} tabIndex={present ? 0 : -1}
      {...(present ? {} : { inert: '', 'aria-hidden': true })}
      initial={still ? false : { opacity: 0, y: 6, scale: 0.97 }}
      animate={{ opacity: 1, y: 0, scale: 1, transition: still ? { duration: 0 } : { type: 'spring', bounce: 0.2, duration: 0.4 } }}
      exit={still ? { transition: { duration: 0 } } : {
        opacity: 0, height: 0, marginTop: 0, marginBottom: 0, transition: { duration: 0.28, ease: [0.16, 1, 0.3, 1] },
      }}
      onKeyDown={(event) => {
        if (disabled || event.target !== event.currentTarget || event.repeat || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) { return; }
        const action = APPROVAL_ACTIONS.find((item) => 'shortcut' in item && item.shortcut.toLowerCase() === event.key.toLowerCase());
        if (action && choices.includes(action.value)) {
          event.preventDefault();
          decide(action.value);
        }
      }}>
      <div className="perm__globe" aria-hidden="true"><i /></div>
      <div className="perm__main">
        <div className="perm__eyebrow"><span className="perm__live" aria-hidden="true" />Needs your decision</div>
        <b className="perm__title">{science ? 'Search a research index?' : 'Search the web?'}</b>
        {reason && <p className="perm__why">{reason}</p>}
        {query && <div className="perm__query" aria-label="Search query"><PaperIcon name="search" /><span><QueryWithYears query={query} /></span></div>}
        <div className="perm__path">
          <span><PaperIcon name="library" />Library</span>
          <span className="perm__dots" aria-hidden="true">{Array.from({ length: 26 }, (_, i) => <i key={i} />)}<b /></span>
          <span><PaperIcon name={science ? 'book-open' : 'globe'} />{science ? 'Research index' : 'Web'}</span>
        </div>
        {query && <small className="perm__note">{note}</small>}
        {children}
      </div>
      <div className="perm__acts" role="group" aria-label="Decision">
        {APPROVAL_ACTIONS.filter((action) => choices.includes(action.value)).map((action) => (
          <button key={action.value} type="button" className={`btn ${action.style} sm`}
            aria-keyshortcuts={'shortcut' in action ? action.shortcut : undefined} aria-busy={busy === action.value || undefined}
            disabled={disabled} onClick={() => decide(action.value)}>
            {action.label}{'badge' in action && <kbd aria-hidden="true">{action.badge}</kbd>}
          </button>
        ))}
      </div>
      {error && <p className="kb-inline-error perm__error" role="alert">{error}</p>}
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

function WebTime({ part, inTrace = false }: { part: KbWebSearchPart; inTrace?: boolean }) {
  const from = Date.parse(part.started_at ?? '');
  const className = inTrace ? 'call__t' : 'kb-web__time';
  if (part.execution === 'running' && Number.isFinite(from)) { return <Elapsed className={className} from={from} />; }
  if (['done', 'error', 'stopped'].includes(part.execution ?? '') && part.duration_ms !== null && part.duration_ms !== undefined
    && Number.isFinite(part.duration_ms) && part.duration_ms >= 0) {
    return <span className={className}>{formatSeconds(part.duration_ms / 1000)}</span>;
  }
  return null;
}

function WebSearchOutcome({ chatId, part, inTrace }: { chatId: string; part: KbWebSearchPart; inTrace: boolean }) {
  const { state, detail } = outcomeState(part);
  const icon = part.status === 'allowed' ? 'web' : part.status === 'denied' ? 'denied' : 'cancelled';
  const [open, setOpen] = useState(false);
  const [all, setAll] = useState(false);
  const count = part.links.length;
  const label = `${state}: ${part.query}`;
  const running = part.execution === 'running';
  const done = part.execution === 'done';
  const error = part.execution === 'error';
  const links = `${count} ${count === 1 ? 'link' : 'links'}`;
  const toggleLabel = `${state} · ${part.query} · ${links}`;
  const mark = running || done ? <StippleGlobe complete={done} /> : <Icon name={error ? 'warning' : icon} size={15} />;
  const completion = done ? <span className="kb-web__completion">Done</span> : null;
  const failure = error ? <p className="kb-inline-error kb-inline-error--flat" role="alert">
    {part.science ? 'The research index could not complete this search. Try again or choose another index.'
      : part.browser ? 'The browser could not complete this search. Try another site.'
      : part.execution_error ?? 'Web search could not be completed. Check the search agent and try again.'}
  </p> : null;
  const countNote = !count && done && part.rules?.only.length ? '0 links on allowed sites' : links;
  const tag = part.status === 'allowed' ? part.auto ? 'Allowed in this chat' : 'Allowed'
    : part.status === 'denied' && !part.auto ? 'Denied' : null;
  const Row = count ? 'button' : 'div';
  return (
    <m.div className={inTrace ? 'call-web' : count ? 'kb-web-done kb-web-done--links' : 'kb-perm-done kb-web-done'}
      data-status={part.status} role="group" aria-label={label}
      initial={inTrace ? false : { opacity: 0 }} animate={{ opacity: 1, transition: SPRING_SMALL }}>
      {inTrace ? (
        <div className="call-web__row">
          <Row className="call" data-state={running ? 'run' : error ? 'error' : 'ok'}
            {...(count ? { type: 'button', 'aria-expanded': open, 'aria-label': toggleLabel, onClick: () => setOpen((v) => !v) } : {})}>
            <span className="call__ic"><PaperIcon name={running ? 'loader-circle' : 'globe'} className={running ? 'spin' : undefined} /></span>
            <span className="call__lb">
              <span role={running && !count ? 'status' : undefined}>
                {done ? `${state.replace(' · allowed in this chat', '')} for` : tag === 'Denied' ? 'Web search for' : state}
              </span>{' '}
              <q>{part.query}</q>
              {tag && <span className="call__tag" data-tone={tag === 'Denied' ? 'danger' : undefined}>{tag}</span>}
              {error && <span className="call__tag" data-tone="danger">Failed</span>}
              {(count > 0 || done) && <span className="call__note">{countNote}</span>}
              {detail && <span className="call__note">{detail}</span>}
            </span>
            <WebTime part={part} inTrace />
            {count > 0 && <PaperIcon name="chevron-down" className="call-web__chev" />}
          </Row>
          <HiddenByRules part={part} />
        </div>
      ) : (count ? (
        <div className="kb-web-fold-row">
          {mark}
          <button type="button" className="kb-web-fold" aria-expanded={open} onClick={() => setOpen((v) => !v)} aria-label={toggleLabel}>
            <b role={running ? 'status' : undefined}>{state}</b>
            <span className="kb-web-fold__query" title={part.query}>{part.query}</span>
            <span className="kb-web-fold__count">· {links}</span>
            {completion}<WebTime part={part} />
            <Icon name={open ? 'chevronUp' : 'chevronDown'} size={12} />
          </button>
          <HiddenByRules part={part} />
        </div>
      ) : (
        <div className="kb-perm-done__row">
          {mark}
          <b role={running ? 'status' : undefined}>{state}</b>
          <span className="kb-perm-done__line" title={part.query}>{part.query}</span>
          {detail && <span className="kb-perm-done__detail">{detail}</span>}
          {completion}<WebTime part={part} />
          {done && <span className="kb-perm-done__detail">{countNote}</span>}
          <HiddenByRules part={part} />
        </div>
      ))}
      {failure}
      {count === 0 && <EverywhereOnce chatId={chatId} part={part} />}
      {count > 0 && open && (
        <ul className="kb-web__links" aria-label="From the web">
          {(all ? part.links : part.links.slice(0, FIRST_LINKS)).map((link) => <WebLinkRow key={link.url} link={link} undated={hasYear(part.query)} />)}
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
  const { client, ui } = useServices();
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
      ui.getState().showToast({ text: 'Web search will ask again in this chat' });
    } catch (error_) {
      setError(errorText(error_));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <span className="dot-sep">·</span>
      <button ref={anchor} type="button" className="wb53" aria-expanded={open} aria-haspopup="dialog"
        aria-label="Web search allowed in this chat" onClick={() => setOpen((v) => !v)}>
        <i aria-hidden="true" />Web allowed
      </button>
      <Popover open={open} onClose={() => setOpen(false)} anchorRef={anchor} label="Web search in this chat"
        placement="bottom-start" className="wb53w" width={300}>
        <div className="wb53-pop">
          <b>Web search · allowed in this chat</b>
          <p>The agent searches without asking{when ? ` since ${when}` : ''}. Each query still shows in the steps, and only the query leaves your computer.</p>
          <p className="m">Other chats and wiki jobs still ask.</p>
          {error && <p className="kb-inline-error kb-inline-error--flat" role="alert">{error}</p>}
          <div className="wb53-pop__a">
            <button type="button" className="btn ghost sm s51-danger" aria-busy={busy} disabled={busy}
              onClick={() => void revoke()}>Stop allowing</button>
          </div>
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

