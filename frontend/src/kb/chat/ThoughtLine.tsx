import { DecisionTag, useBbToolApproval } from './AgentDecision';
import { PaperIcon } from '../paper/Icon';
import { useEffect, useId, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import type { KbMessage, KbMessagePart, KbToolPart, KbWebSearchPart } from '../../api/kb/types.gen';
import { useMotionLevel } from '../ui/motionLevel';
import './thoughtLine.css';

export type CallState = 'run' | 'done' | 'stopped' | 'error' | 'unknown';

export interface ToolCall {
  /** Index of the part in the message (stable while it streams: parts are only appended). */
  index: number;
  name: string;
  label: string;
  state: CallState;
  startedAt?: number;
  durationMs?: number;
  callId?: string;
  command?: string;
  note?: string;
}

/** Each outcome is explicit; a stale running checkpoint in a finished answer is unknown. */
export function toolCall(part: KbToolPart, state: KbMessage['state'], index: number): ToolCall {
  const callState: CallState = part.status === 'running' ? (state === 'streaming' ? 'run' : 'unknown') : part.status ?? 'unknown';
  const startedAt = Date.parse(part.started_at ?? '');
  const call: ToolCall = { index, name: part.name, label: part.label, state: callState };
  if (part.call_id) { call.callId = part.call_id; }
  if ('command' in part && typeof part.command === 'string') { call.command = part.command; }
  if ('note' in part && typeof part.note === 'string') { call.note = part.note; }
  if (Number.isFinite(startedAt)) { call.startedAt = startedAt; }
  const durationMs = part.duration_ms;
  if (typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs >= 0) { call.durationMs = durationMs; }
  return call;
}

type Step = { key: string; index: number; call: ToolCall } |
  { key: string; index: number; search: KbWebSearchPart; failed: boolean };

/** The SKAZ search transports predate call IDs in request cards. Coalesce each legacy card
 * with at most one preceding tool of the same transport. Native search cards use real IDs. */
function searchTool(part: KbWebSearchPart): string | null {
  if (part.science) { return 'skaz_science_search'; }
  if (part.browser || part.searcher || part.engine !== 'claude_code') { return 'skaz_web_search'; }
  return null;
}

function traceSteps(parts: ReadonlyArray<KbMessagePart>, state: KbMessage['state']): Array<Step> {
  const toolSteps = new Map<string, Extract<Step, { call: ToolCall }>>();
  parts.forEach((part, index) => {
    if (part.type !== 'tool') { return; }
    const key = part.call_id ? `tool:${part.call_id}` : `step:${index}`;
    const first = toolSteps.get(key)?.index ?? index;
    toolSteps.set(key, { key, index: first, call: toolCall(part, state, first) });
  });
  const searches = new Map<string, Extract<Step, { search: KbWebSearchPart }>>();
  const legacyTools = [...toolSteps.values()].filter(({ call }) =>
    call.name.endsWith('skaz_web_search') || call.name.endsWith('skaz_science_search'));
  parts.forEach((part, index) => {
    if (part.type !== 'web_search') { return; }
    const key = `search:${part.call_id ?? part.id}`;
    if (searches.has(key)) { return; }
    const transport = searchTool(part);
    const exact = part.call_id ? toolSteps.get(`tool:${part.call_id}`) : undefined;
    const linked = exact ?? (transport
      ? legacyTools.find((step) => step.index < index && toolSteps.has(step.key) && step.call.name.endsWith(transport))
      : undefined);
    if (linked) { toolSteps.delete(linked.key); }
    searches.set(key, { key, index: linked?.index ?? index, search: part, failed: part.execution === 'error' || exact?.call.state === 'error' });
  });
  return [...toolSteps.values(), ...searches.values()].sort((a, b) => a.index - b.index);
}

export function callStates(parts: ReadonlyArray<KbMessagePart>, state: KbMessage['state']): Array<ToolCall> {
  return traceSteps(parts, state).flatMap((step) => 'call' in step ? [step.call] : []);
}

/** Seconds in 0.1 s steps (floored, so a timer never runs ahead); past a minute m:ss. */
export function formatSeconds(seconds: number): string {
  const tenths = Math.max(0, Math.floor(Math.round(seconds * 1000) / 100));
  if (tenths < 600) { return `${Math.floor(tenths / 10)}.${tenths % 10} s`; }
  const whole = Math.floor(tenths / 10);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
}

/** The icon of a SKAZ tool (backend chats/resolve.py _TOOL_LABELS); anything else is the generic tool. */
const TOOL_ICON: ReadonlyArray<[string, string]> = [
  ['skaz_wiki_index', 'book-open'],
  ['skaz_read_page', 'book-open'],
  ['skaz_search', 'search'],
  ['skaz_grep', 'search'],
  ['skaz_neighbors', 'git-branch'],
  ['skaz_research_status', 'search'],
  ['skaz_science_search', 'search'],
  ['skaz_web_search', 'globe'],
  ['WebSearch', 'globe'],
  ['skaz_web_read', 'globe'],
  ['skaz_read_material', 'file-text'],
  ['skaz_list_materials', 'file-text'],
  ['skaz_list_folders', 'folder'],
  ['skaz_recent_speech', 'mic'],
  ['skaz_get_fragment', 'quote'],
  ['skaz_answer_blocks', 'table'],
  ['reasoning', 'brain'],
  ['command', 'terminal'],
  ['plan-steps', 'list-checks'],
  ['plan-change', 'list-checks'],
  ['file-change', 'pencil'],
  ['file-read', 'file-text'],
  ['search', 'search'],
];
function toolIcon(name: string): string {
  return TOOL_ICON.find(([tool]) => name.endsWith(tool))?.[1] ?? 'wrench';
}

/** A ticking (or, with `to`, frozen) time since `from`, in 0.1 s steps. */
export function Elapsed({ from, to, className, role }: { from: number; to?: number | null; className: string; role?: 'timer' }) {
  const [now, setNow] = useState(Date.now);
  const frozen = to !== undefined && to !== null;
  useEffect(() => {
    if (frozen) { return undefined; }
    const id = setInterval(() => setNow(Date.now()), 100);
    return () => clearInterval(id);
  }, [frozen]);
  return <span className={className} role={role}>{formatSeconds(((frozen ? to : now) - from) / 1000)}</span>;
}

/** A call's arrival may animate; its times are backend facts, not the component's mount clock. */
export function CallChip({ call, messageId }: { call: ToolCall; messageId?: string }) {
  const approval = useBbToolApproval(messageId, call.callId);
  const command = call.command ?? approval?.command;
  const running = call.state === 'run';
  const quoted = /^(.*)“([^”]+)”(.*)$/u.exec(call.label);
  return (
    <><li className="call" data-state={call.state}>
      <span className="call__ic"><PaperIcon name={running ? 'loader-circle' : toolIcon(call.name)}
        className={running ? 'spin' : undefined} /></span>
      <span className="call__lb">
        {quoted ? <>{quoted[1]}<q>{quoted[2]}</q>{quoted[3]}</> : call.label}
        {approval && <DecisionTag decision={approval.decision} />}
        {call.note && <span className="call__note">{call.note}</span>}
        {running && <span className="kb-visually-hidden"> running</span>}
        {call.state === 'error' && <span className="call__tag" data-tone="danger">Failed</span>}
        {call.state === 'stopped' && <span className="call__note">Stopped</span>}
        {call.state === 'unknown' && <span className="call__note">Result unknown</span>}
      </span>
      {running && call.startedAt !== undefined && <Elapsed className="call__t" from={call.startedAt} />}
      {!running && call.state !== 'unknown' && call.durationMs !== undefined && (
        <span className="call__t">{formatSeconds(call.durationMs / 1000)}</span>
      )}
    </li>
    {!running && command && <li className="call-sub"><code>$ {command}</code></li>}</>
  );
}

/** When the answer started: its `created_at`, unless the clock disagrees (then when this window first saw it). */
function startOf(message: KbMessage, firstSeen: number): number {
  const t = Date.parse(message.created_at);
  return Number.isFinite(t) && t <= firstSeen + 2000 ? Math.min(t, firstSeen) : firstSeen;
}

// React 18 requires the attribute form. Collapsed controls stay out of the tab order.
const INERT = { inert: '' };
export const FOLD_UNMOUNT_MS = 400;

/** Counts are cumulative in completion order, which can differ from the tool row order. */
function materialProgress(message: KbMessage, cited: number) {
  let found: number | undefined;
  let read: number | undefined;
  for (const part of message.parts) {
    if (part.type !== 'tool' || part.status !== 'done') { continue; }
    if (typeof part.found_materials === 'number') { found = Math.max(found ?? 0, part.found_materials); }
    if (typeof part.read_materials === 'number') { read = Math.max(read ?? 0, part.read_materials); }
  }
  if (found === undefined && read === undefined && !cited) { return null; }
  const facts = [];
  if (found !== undefined) { facts.push(`${found} found`); }
  if (read !== undefined) { facts.push(`${read} read`); }
  if (cited || message.state === 'done') { facts.push(`${cited} cited`); }
  return <div className="kb-thought__materials">Materials · {facts.join(' · ')}</div>;
}

function phaseLabel(parts: ReadonlyArray<KbMessagePart>, steps: Array<Step>): string {
  const running = steps.filter((step) => 'search' in step
    ? step.search.status === 'allowed' && step.search.execution === 'running'
    : step.call.state === 'run').at(-1);
  if (running && 'search' in running) {
    return running.search.science ? 'Searching a research index' : 'Searching the web';
  }
  if (running && 'call' in running) {
    const name = running.call.name;
    if (name.endsWith('skaz_science_search')) { return 'Searching a research index'; }
    if (/skaz_web_search$|WebSearch$/u.test(name)) { return 'Searching the web'; }
    if (/skaz_(search|grep|list_materials|list_folders)$/u.test(name)) { return 'Searching the library'; }
    if (/skaz_(read_page|wiki_index)$/u.test(name)) { return 'Opening the wiki'; }
    if (/skaz_(read_material|recent_speech|get_fragment)$|^file-read$/u.test(name)) { return 'Reading a source'; }
    return running.call.label;
  }
  return steps.length || parts.some((p) => p.type === 'text' && p.text.trim()) ? 'Writing the answer' : 'Reading the session';
}
/** The Paper disclosure is shared by the live phase and the settled work summary. */
export function ThoughtLine({ message, head, inlineTools = false, cited = 0, pendingSearch, renderSearch,
  inlineActivityId, externalDecision = false }: {
  message: KbMessage;
  head: string | null;
  inlineTools?: boolean;
  cited?: number;
  pendingSearch?: ReactNode;
  renderSearch?: (part: KbWebSearchPart) => ReactNode;
  inlineActivityId?: string;
  externalDecision?: boolean;
}) {
  const { parts, state } = message;
  const steps = useMemo(() => traceSteps(parts, state), [parts, state]);
  const [firstSeen] = useState(Date.now);
  const start = startOf(message, firstSeen);
  const [open, setOpen] = useState(false);
  const level = useMotionLevel();
  const foldId = useId();
  const working = state === 'streaming';
  const waiting = working && (externalDecision || parts.some((p) => (
    (p.type === 'web_search' || p.type === 'permission' || p.type === 'question') && p.status === 'pending'
  )));
  const liveLabel = working ? waiting ? 'Waiting for your decision' : head ?? phaseLabel(parts, steps) : undefined;
  const completed = steps.filter((step) => 'call' in step || step.search.status !== 'pending');
  const failed = completed.filter((step) => 'call' in step ? step.call.state === 'error' : step.failed).length;
  const rows = completed.filter((step) => 'call' in step ? !inlineTools : !!renderSearch);
  const progress = materialProgress(message, cited);
  const expandable = working || rows.length > 0 || !!inlineActivityId || !!progress;
  const unfolded = open && expandable;
  const [kept, setKept] = useState(false);
  if (unfolded && !kept) { setKept(true); }
  if (!unfolded && kept && level !== 'full') { setKept(false); }
  useEffect(() => {
    if (unfolded || !kept || level !== 'full') { return undefined; }
    const timer = setTimeout(() => setKept(false), FOLD_UNMOUNT_MS);
    return () => clearTimeout(timer);
  }, [unfolded, kept, level]);

  const workedMs = message.work_duration_ms;
  const stopped = state === 'cancelled';
  const interrupted = state === 'interrupted' || state === 'failed';
  if (!working && !stopped && !steps.length && workedMs == null) { return progress; }
  const Summary = expandable ? 'button' : 'div';
  const controls = inlineActivityId ? `${foldId} ${inlineActivityId}` : foldId;
  return (
    <div className="th" data-open={unfolded} data-state={working ? waiting ? 'waiting' : 'run' : 'done'} data-level={level}>
      <Summary className="th__sum" type={expandable ? 'button' : undefined} aria-expanded={expandable ? unfolded : undefined}
        aria-label={liveLabel} aria-controls={expandable ? controls : undefined}
        onClick={expandable ? () => setOpen((v) => !v) : undefined}>
        {working ? (
          <>
            <span className="th__mark th__mark--live" aria-hidden="true"><i /></span>
            <span className={waiting ? 'th__label' : 'th__label shimmer'} role="status">
              {liveLabel}
            </span>
            <span className="dot-sep"> · </span>
            <Elapsed className="th__time tnum" role="timer" from={start} />
          </>
        ) : (
          <>
            <span className="th__mark"><PaperIcon name={stopped ? 'square' : interrupted ? 'circle-alert' : 'check'} /></span>
            <span>{stopped ? 'Stopped' : interrupted ? 'Interrupted' : 'Worked'}
              {workedMs != null && `${stopped || interrupted ? ' after ' : ' for '}${formatSeconds(workedMs / 1000)}`}
            </span>
            <span className="dot-sep"> · </span><span>{completed.length} {completed.length === 1 ? 'step' : 'steps'}</span>
            {failed > 0 && <><span className="dot-sep"> · </span><span className="th__err">{failed} failed</span></>}
          </>
        )}
        {expandable && <PaperIcon name="chevron-down" className="chev" />}
      </Summary>
      <div className="th__ask">{pendingSearch}</div>
      <div id={foldId} className="th__fold" data-open={unfolded}
        aria-hidden={unfolded ? undefined : true} {...(unfolded ? {} : INERT)}
        onTransitionEnd={(event) => { if (event.target === event.currentTarget && !unfolded) { setKept(false); } }}>
        <div>
          {(unfolded || kept) && <>
            {progress}
            {rows.length > 0 && <ol className="calls" aria-label="Work steps">
              {rows.map((step) => 'call' in step ? <CallChip key={step.key} messageId={message.id} call={step.call} />
                : <li key={step.key}>{renderSearch?.(step.search)}</li>)}
            </ol>}
          </>}
        </div>
      </div>
    </div>
  );
}
