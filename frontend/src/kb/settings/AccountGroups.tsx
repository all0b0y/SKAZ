import { useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode, RefObject } from 'react';
import { createPortal } from 'react-dom';
import { useAgents, useServices } from '../state/context';
import type { KbAgent } from '../../api/kb/types.gen';
import { useMotionLevel, useStillIndicators } from '../ui/motionLevel';
import { copyToClipboard } from '../../lib/clipboard';
import { Button, IconButton } from '../ui';
import { AgentSetupHint } from './LiveRows';

export type TakeSetupRequest = () => 'pointer' | 'keyboard' | null;

function commandFor(agent: KbAgent) {
  return agent.id !== 'hermes' && agent.state === 'not_installed' && agent.install.manual_command.trim()
    ? agent.install.manual_command : null;
}

export function SetupCommand({ agent }: { agent: KbAgent }) {
  const [message, setMessage] = useState('');
  const command = commandFor(agent);
  if (!command) { return null; }
  return <div className="kb-agentcommand">
    <span className="kb-agentcommand__label">Manual setup</span>
    <div><code>{command}</code><IconButton icon="copy" size="sm" label={'Copy command for ' + agent.name}
      onClick={() => { void copyToClipboard(command).then(ok => setMessage(ok ? 'Command copied.' : 'Select and copy the command above.')); }} /></div>
    {message && <span role="status">{message}</span>}
  </div>;
}

/** A sign-in or Check can move the row between groups while it owns focus, feedback or an install dialog. */
function AccountEntry({ group, index, children }: {
  group: RefObject<HTMLElement | null>; index: number; children: ReactNode;
}) {
  const [host] = useState(() => document.createElement('div'));
  useLayoutEffect(() => () => host.remove(), [host]);
  useLayoutEffect(() => {
    const parent = group.current;
    if (!parent) { return; }
    host.setAttribute('data-account-index', String(index));
    const before = Array.from(parent.querySelectorAll<HTMLElement>(':scope > [data-account-index]'))
      .find(el => el !== host && Number(el.dataset.accountIndex) > index) ?? null;
    if (host.parentElement !== parent || host.nextElementSibling !== before) {
      const focused = host.querySelector<HTMLElement>(':focus');
      parent.insertBefore(host, before);
      focused?.focus({ preventScroll: true });
    }
  }, [group, index, host]);
  return createPortal(children, host);
}

export function AccountGroups({ renderRow, takeSetupRequest }: {
  renderRow: (agent: KbAgent) => ReactNode; takeSetupRequest: TakeSetupRequest;
}) {
  const catalog = useAgents(s => s.agents);
  const error = useAgents(s => s.error);
  const { agents } = useServices();
  const ready = useRef<HTMLElement>(null);
  const setup = useRef<HTMLElement>(null);
  const level = useMotionLevel();
  const still = useStillIndicators();
  useLayoutEffect(() => {
    const group = setup.current;
    if (!group || !catalog) { return; }
    const input = takeSetupRequest();
    if (!input) { return; }
    const animate = input === 'pointer' && !still;
    group.focus({ preventScroll: true });
    group.scrollIntoView?.({ block: 'start', behavior: animate && level === 'full' ? 'smooth' : 'instant' });
    if (animate) {
      group.querySelectorAll('[data-account-index]').forEach((row, i) => row.animate?.(
        level === 'full' ? { opacity: [0, 1], transform: ['translateY(8px)', 'translateY(0)'] } : { opacity: [0, 1] },
        { duration: level === 'full' ? 260 : 160, delay: level === 'full' ? Math.min(i, 9) * 45 : 0,
          easing: 'cubic-bezier(.23,1,.32,1)', fill: 'backwards' }));
    }
  }, [takeSetupRequest, catalog, level, still]);
  if (!catalog) {
    return error ? <div role="alert">Couldn’t read: {error} <Button size="sm" onClick={() => void agents.getState().refresh()}>Try again</Button></div>
      : <p role="status" className="kb-muted">Reading…</p>;
  }
  return <>
    <AgentSetupHint />
    <section className="kb-sgroup kb-accountgroup" aria-label="Ready agents" ref={ready}>
      <h4 className="kb-sgroup__title">Agents · ready</h4>
    </section>
    <section className="kb-sgroup kb-accountgroup" aria-label="Set up more agents" tabIndex={-1} ref={setup}>
      <h4 className="kb-sgroup__title">Set up</h4>
      {catalog.agents.some(commandFor) && <p className="kb-accountgroup__note">Copy a command, run it in Terminal, then press Check.</p>}
    </section>
    {catalog.agents.map((agent, index) => <AccountEntry key={agent.id} index={index} group={agent.state === 'ready' ? ready : setup}>
      {renderRow(agent)}
    </AccountEntry>)}
  </>;
}
