import { useState } from 'react';
import type { KbAgent } from '../../api/kb/types.gen';
import { copyToClipboard } from '../../lib/clipboard';
import { Button } from '../ui';

// The accepted catalog extends the older four-engine contract. Read display data only;
// do not turn an instruction into an install recipe or an ACP launch command.
export function hasManualSetup(agent: KbAgent) {
  return !agent.installed && ['pi', 'cursor', 'omp', 'grok'].includes(agent.id);
}

function instruction(agent: KbAgent) {
  const hint = 'manual_install' in agent ? agent.manual_install : undefined;
  if (!hint || typeof hint !== 'object' || !('message' in hint) || typeof hint.message !== 'string') {
    return { command: null, message: 'No verified installation instruction is available for this agent.' };
  }
  return { message: hint.message, command: 'command' in hint && typeof hint.command === 'string' && hint.command.trim() ? hint.command : null };
}

function Instruction({ agent }: { agent: KbAgent }) {
  const { command, message } = instruction(agent);
  const [notice, setNotice] = useState('');
  return <div className="kb-manual-agent__instruction">
    <p>{message}</p>
    {command && <><code>{command}</code><Button size="sm" onClick={async () => {
      setNotice(await copyToClipboard(command) ? 'Copied.' : 'Couldn’t copy. Select the command to copy it manually.');
    }}>Copy command</Button></>}
    {notice && <span role="status">{notice}</span>}
  </div>;
}

export function ManualAgentSetup({ agents }: { agents: readonly KbAgent[] }) {
  const rows = agents.filter(hasManualSetup);
  const [id, select] = useState('');
  const selected = rows.find((a) => a.id === id);
  if (!rows.length) { return null; }
  return <section aria-label="Manual agent setup" className="kb-manual-agent">
    <label>Manual setup <select value={selected?.id ?? ''} onChange={(e) => select(e.target.value)}>
      <option value="">Choose an agent…</option>
      {rows.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
    </select></label>
    {selected && <Instruction key={`${selected.id}:${instruction(selected).command}`} agent={selected} />}
  </section>;
}
