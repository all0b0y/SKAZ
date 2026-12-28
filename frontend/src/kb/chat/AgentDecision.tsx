import { createContext, useContext } from 'react';
import type { ReactNode } from 'react';
import { m, useIsPresent } from 'motion/react';
import type {
  BbNativeApprovalKind, BbNativeDecision, BbNativeInteraction, BbProductDecision, BbProductInteraction, BbResolvedApproval,
} from '../../api/bbCapabilities';
import { PaperIcon } from '../paper/Icon';
import { useReducedMotion } from '../ui/motionLevel';

type NativeApproval = Extract<BbNativeInteraction, { kind: 'approval' }>;
type Approval = NativeApproval | BbProductInteraction;
type Decision = BbProductDecision | BbNativeDecision;

const subjects = {
  command: { kind: 'command', title: 'Run a command?', icon: 'terminal' },
  file_change: { kind: 'file', title: 'Change a file?', icon: 'file-pen' },
  plan: { kind: 'plan', title: 'Approve the plan?', icon: 'list-checks' },
  tool_use: { kind: 'tool', title: 'Use a tool?', icon: 'plug' },
  permission_grant: { kind: 'grant', title: 'Give access?', icon: 'key-round' },
} satisfies Record<BbNativeApprovalKind, { kind: string; title: string; icon: string }>;

function subjectOf(part: Approval) {
  return part.kind === 'approval' ? subjects[part.subject] : { ...subjects.file_change, title: part.title };
}

function Detail({ kind, detail, file }: { kind: string; detail: string; file?: string | null }) {
  if (kind === 'command') {
    return <div className="perm__query ap53__cmd"><span className="ap53__ps" aria-hidden="true">$</span><span>{detail}</span></div>;
  }
  const lines = detail.split(/\r?\n/u);
  if (kind === 'file' && lines.some((line) => /^[+-]/u.test(line))) {
    return <div className="ap53__diff" role="group" aria-label={file ? `Change to ${file}` : 'File changes'}>
      {file && <div className="ap53__file">{file}</div>}
      {lines.map((line, i) => {
        const m = line.startsWith('+') ? 'add' : line.startsWith('-') ? 'del' : 'ctx';
        const text = m === 'ctx' && !line.startsWith(' ') ? line : line.slice(1);
        return <div className="ap53__ln" data-m={m} key={i}>
          <i aria-hidden="true">{m === 'del' ? '−' : m === 'add' ? '+' : ' '}</i>
          {m === 'del' ? <del>{text}</del> : m === 'add' ? <ins>{text}</ins> : <span>{text}</span>}
        </div>;
      })}
    </div>;
  }
  if (kind === 'plan' && lines.length > 1) {
    return <ol className="ap53__plan">{lines.filter((line) => line.trim()).map((line, i) =>
      <li key={i}>{line.replace(/^\s*(?:\d+[.)]|[-*•])\s+/u, '')}</li>)}</ol>;
  }
  return <div className="perm__query ap53__tool"><span className="mono">{detail}</span></div>;
}

const labels = { allow: 'Allowed once', allow_once: 'Allowed once', allow_chat: 'Allowed in this chat', deny: 'Denied' };
const russianLabels = { allow: 'Разрешено один раз', allow_once: 'Разрешено один раз', allow_chat: 'Разрешено в этом чате', deny: 'Отклонено' };
const russian = () => document.documentElement.lang.toLowerCase().startsWith('ru');

export function DecisionTag({ decision }: { decision: Decision }) {
  return <span className="call__tag" data-tone={decision === 'deny' ? 'danger' : 'ok'}>{(russian() ? russianLabels : labels)[decision]}</span>;
}

export const BbToolApprovals = createContext<ReadonlyArray<BbResolvedApproval>>([]);

export function useBbToolApproval(messageId?: string, itemId?: string | null) {
  const approvals = useContext(BbToolApprovals);
  if (!messageId || !itemId) { return undefined; }
  const match = approvals.find(({ part }) => part.messageId === messageId && part.itemId === itemId);
  if (!match) { return undefined; }
  const { decision, part } = match;
  return { decision, command: part.subject === 'command' ? part.detail : null };
}

function requestLabel(part: NativeApproval) {
  const what = part.detail && !part.detail.includes('\n') ? <q>{part.detail}</q> : null;
  switch (part.subject) {
    case 'command': return part.detail ? <>Asked to run <q>{part.detail.split(' ').slice(0, 2).join(' ')}</q></> : 'Asked to run a command';
    case 'file_change': return what ? <>Asked to change {what}</> : 'Asked to change a file';
    case 'tool_use': return what ? <>Asked to use {what}</> : 'Asked to use a tool';
    case 'permission_grant': return what ? <>Asked for access to {what}</> : 'Asked for access';
    case 'plan': return 'Asked to approve the plan';
  }
}

/** A decision without its own work row does not establish whether the action ran. */
export function DecisionRow({ part, decision, children }: { part: Approval; decision?: Decision; children?: ReactNode }) {
  const product = part.kind !== 'approval' ? part : null;
  const message = product?.effect === 'failed' ? 'Could not apply' : product?.status === 'cancelled' ? 'Cancelled'
    : product?.status === 'undone' ? 'Undone' : null;
  return <div className="call ap53-done" data-state={decision === 'deny' || message ? 'stopped' : 'ok'}>
    <span className="call__ic"><PaperIcon name={subjectOf(part).icon} /></span>
    <span className="call__lb">
      {part.kind === 'approval' ? requestLabel(part) : part.title}
      {decision && <DecisionTag decision={decision} />}
      {message && <span className="call__note" role="status">{message}</span>}
    </span>
    {children}
  </div>;
}

interface Props {
  part: Approval;
  loose?: boolean;
  busy?: Decision | null;
  blocked: boolean;
  decide: (value: Decision) => void;
}

export function AgentDecision({ part, blocked, busy, loose, decide }: Props) {
  const { kind, title } = subjectOf(part);
  const reason = part.kind === 'approval' && part.reason !== part.detail ? part.reason : null;
  const note = part.kind === 'approval' && part.note !== part.detail ? part.note : null;
  const file = kind === 'file' && part.detail && /^[+-]/mu.test(part.detail) ? note : null;
  const offered: ReadonlyArray<Decision> = part.decisions;
  const once = part.kind === 'approval' ? 'allow_once' : 'allow';
  const primary = offered.includes(once) ? once : null;
  const tool = (part.kind === 'approval' && part.subject === 'tool_use') || part.kind === 'mcp_call';
  const ru = tool && russian();
  const actions = (['deny', 'allow_chat', once] as const).filter((value) => offered.includes(value));
  const present = useIsPresent();
  const still = useReducedMotion();
  const disabled = blocked || !!busy || !present;
  return (
    <m.div className="perm perm--act" role="group" aria-label={title} data-kind={kind} tabIndex={present ? 0 : -1}
      {...(present ? {} : { inert: '', 'aria-hidden': true })}
      initial={still ? false : { opacity: 0, y: 6, scale: 0.97 }}
      animate={{ opacity: 1, y: 0, scale: 1, transition: still ? { duration: 0 } : { type: 'spring', bounce: 0.2, duration: 0.4 } }}
      exit={still ? { transition: { duration: 0 } } : {
        opacity: 0, height: 0, marginTop: 0, marginBottom: 0, transition: { duration: 0.28, ease: [0.16, 1, 0.3, 1] },
      }}
      onKeyDown={(event) => {
        if (disabled || event.target !== event.currentTarget || event.repeat || event.nativeEvent.isComposing || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) { return; }
        const value = event.key === 'Enter' ? primary : event.key.toLowerCase() === 'n' ? 'deny' : null;
        if (value && offered.includes(value)) {
          event.preventDefault();
          decide(value);
        }
      }}>
      <div className="perm__main">
        <div className="perm__eyebrow"><span className="perm__live" aria-hidden="true" />Needs your decision
          {loose && <span className="ap53__loose">· asked between answers</span>}
        </div>
        <b className="perm__title">{title}</b>
        {reason && <p className="perm__why">{reason}</p>}
        {part.detail && <Detail kind={kind} detail={part.detail} file={file} />}
        {note && !file && <small className="perm__note">{kind === 'command' ? 'in ' : ''}{note}</small>}
      </div>
      <div className="perm__acts" role="group" aria-label="Decision">
        {actions.map((value) => {
          const deny = value === 'deny';
          const style = deny ? 'ghost' : value === primary ? 'fill' : 'line';
          const label = deny ? kind === 'plan' ? 'Keep planning' : ru ? 'Отклонить' : 'Deny'
            : value === 'allow_chat' ? ru ? 'Разрешить всегда в этом чате' : tool ? 'Always allow in this chat' : 'Allow in this chat'
              : kind === 'plan' ? 'Start' : ru ? 'Разрешить один раз' : 'Allow once';
          const key = deny ? 'N' : value === primary ? 'Enter' : null;
          return <button type="button" key={value} className={`btn ${style} sm`}
            aria-keyshortcuts={key ?? undefined} aria-busy={busy === value || undefined}
            onKeyDown={event => {
              if ((event.key === 'Enter' || event.key === ' ') && (event.repeat || event.nativeEvent.isComposing ||
                  event.shiftKey || event.ctrlKey || event.altKey || event.metaKey)) {event.preventDefault();}
            }}
            disabled={disabled} onClick={() => decide(value)}>
            {label}{key && <kbd aria-hidden="true">{deny ? 'N' : '↵'}</kbd>}
          </button>;
        })}
      </div>
    </m.div>
  );
}
