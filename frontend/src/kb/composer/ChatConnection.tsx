import { useEffect, useRef, useState } from 'react';
import type { KbAgent, KbChatProfile } from '../../api/kb/types.gen';
import { errorText } from '../api/client';
import type { EngineId } from '../api/names';
import { useServices } from '../state/context';
import { Modal } from '../ui/Modal';

export function usePersonalAgent(chatId: string | null, engine: EngineId | undefined, active: boolean) {
  const { client } = useServices();
  const [revision, bump] = useState(0);
  const [reply, setReply] = useState<{ key: string; agent?: KbAgent; error?: string }>();
  const key = active && engine && chatId ? `${chatId}/${engine}/${revision}` : null;
  useEffect(() => {
    if (!key || !chatId) { setReply(undefined); return; }
    let live = true;
    void client.call('GET /kb/chats/{chat_id}/profile', { path: { chat_id: chatId }, query: { refresh: revision > 0 } })
      .then((agent) => { if (live && agent.id === engine) { setReply({ key, agent }); } })
      .catch((e: unknown) => { if (live) { setReply({ key, error: errorText(e) }); } });
    return () => { live = false; };
  }, [key, chatId, engine, revision, client]);
  return { agent: reply?.key === key ? reply?.agent : undefined,
    error: reply?.key === key ? reply?.error : undefined, recheck: () => bump((n) => n + 1) };
}

interface Props {
  agents: KbAgent[]; engine: EngineId; existing: boolean; personal: boolean; disabled: boolean;
  change: (engine: EngineId, mode: KbChatProfile['mode']) => Promise<string | null>;
}

export function ChatConnection({ agents, engine, existing, personal, disabled, change }: Props) {
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<EngineId>(engine);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const saving = useRef(false);
  const candidates = agents.filter((a) => a.personal_profile_available && (!existing || a.id === engine));
  if (!personal && !candidates.length) { return null; }
  const label = personal ? 'My agent profile' : 'SKAZ tools only';
  const apply = async (mode: KbChatProfile['mode']) => {
    if (busy || saving.current || disabled) { return; }
    saving.current = true; setBusy(true); setError('');
    try {
      const problem = await change(selected, mode);
      if (problem) { setError(problem); } else { setOpen(false); }
    } catch (e) { setError(errorText(e)); }
    finally { saving.current = false; setBusy(false); }
  };
  return <>
    <button className="kb-picker kb-chat-connection" type="button" aria-label={`Chat connection: ${label}`}
      aria-haspopup="dialog" disabled={disabled} onClick={() => {
        setSelected(candidates.find((a) => a.id === engine)?.id ?? candidates[0]?.id ?? engine);
        setError(''); setOpen(true);
      }}>{label}</button>
    <Modal open={open} title="Connection for this chat" onClose={() => { if (!saving.current) { setOpen(false); } }}>
      <div className="kb-profile-options">
        {!existing && candidates.length > 1 && <label>Installed agent <select value={selected} disabled={busy}
          onChange={(e) => { const agent = candidates.find((a) => a.id === e.target.value); if (agent) { setSelected(agent.id); } }}>
          {candidates.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
        </select></label>}
        <p><b>SKAZ tools only</b><br />Keep your terminal skills and service connections separate.</p>
        <p><b>My agent profile · {agents.find((a) => a.id === selected)?.name ?? selected}</b><br />
          This agent can use its existing sign-in, compatible skills and connected services. Its personal tools follow its own permissions, not SKAZ’s prompts. SKAZ still controls its library tools.</p>
        <p>{existing ? 'This chat’s history goes to the selected agent on your next message.' : 'Connecting creates a chat without sending your draft.'} Other chats and external clients do not get this access. Disconnecting does not sign you out.</p>
        {error && <p role="alert">{error}</p>}
        <div className="kb-profile-actions"><button type="button" disabled={busy} onClick={() => setOpen(false)}>Cancel</button>
          <button type="button" disabled={busy || disabled} onClick={() => void apply(personal ? 'skaz' : 'personal')}>
            {personal ? 'Use SKAZ tools only' : 'Use my profile in this chat'}</button></div>
      </div>
    </Modal>
  </>;
}
