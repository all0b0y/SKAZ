import { useRef, useState } from 'react';
import type { KbAgent } from '../../api/kb/types.gen';
import type { ComposerBusState } from '../state/composer';
import { useAgents, useChats, useComposerBus } from '../state/context';
import { errorText } from '../api/client';
import { Button } from '../ui';

type Target = NonNullable<ComposerBusState['profileTarget']>;

function Options({ target, agents }: { target: Target; agents: KbAgent[] }) {
  const candidates = agents.filter(a => a.personal_profile_available && (!target.chatId || target.engine === a.id));
  const [picked, select] = useState(target.engine);
  const selected = candidates.find(a => a.id === picked) ?? candidates[0];
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const apply = async () => {
    if (pending.current || target.blocked || (!selected && !target.personal)) { return; }
    pending.current = true; setBusy(true); setError('');
    try { setError(await target.apply(target.personal ? target.engine : selected!.id, target.personal ? 'skaz' : 'personal') ?? ''); }
    catch (e) { setError(errorText(e)); }
    finally { pending.current = false; setBusy(false); }
  };
  return <div className="kb-profile-options">
    <p>Current mode: <strong>{target.personal ? 'My agent profile' : 'SKAZ tools only'}</strong></p>
    {!target.chatId && candidates.length > 1 && <label>Installed agent <select value={selected?.id} disabled={busy || target.blocked}
      onChange={e => { const agent = candidates.find(a => a.id === e.target.value); if (agent) { select(agent.id); } }}>
      {candidates.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
    </select></label>}
    <p>SKAZ tools only keeps your terminal skills and service connections separate.</p>
    <p>My agent profile uses the agent’s sign-in, compatible skills and services for this chat only. Its personal tools follow its own permissions. SKAZ still controls its library tools.</p>
    <p>{target.chatId ? 'The next message shares this chat’s history with the selected agent.' : 'Connecting creates a chat without sending your draft.'} Other chats are unchanged. Disconnecting does not sign you out.</p>
    {target.problem && <p role="status">{target.problem} {target.retry && <Button disabled={busy || target.blocked} onClick={target.retry}>Check personal profile again</Button>}</p>}
    {target.blocked ? <p role="status">Finish the current action before changing the profile.</p> : !target.personal && !selected && <p>No personal profile is available for this agent.</p>}
    {(selected || target.personal) && <Button disabled={busy || target.blocked} onClick={() => void apply()}>{target.personal ? 'Use SKAZ tools only' : 'Use my profile in this chat'}</Button>}
    {error && <p role="alert">{error}</p>}
  </div>;
}

export function ChatProfileSettings() {
  const target = useComposerBus(s => s.profileTarget);
  const chatId = useChats(s => s.currentId);
  const title = useChats(s => s.list.find(c => c.id === chatId)?.title ?? (chatId ? s.chats[chatId]?.chat?.title : null));
  const agents = useAgents(s => s.agents);
  return <section aria-label="Chat profile"><h4 className="kb-sgroup__title">Chat profile</h4>
    {target && target.chatId === chatId && agents ? <><p>{title ?? (chatId ? 'Current chat' : 'New chat')}</p>
      <Options key={`${chatId}/${target.engine}`} target={target} agents={agents.agents} /></> : <p>Open a chat to manage its profile.</p>}
  </section>;
}
