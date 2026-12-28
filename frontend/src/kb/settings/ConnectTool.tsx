import { useState } from 'react';
import type { BridgeApi } from '../../api/bridge';
import type { KbCheckedSource, KbExternalItem } from '../../api/kb/types.gen';
import { errorText } from '../api/client';
import { Button } from '../ui';
import { Modal } from '../ui/Modal';
import type { ToolKind } from './ToolTabs';

interface Props {
  kind: ToolKind;
  check: NonNullable<BridgeApi['checkToolSource']>;
  connect: NonNullable<BridgeApi['connectToolSource']>;
  added: (item: KbExternalItem) => void;
  close: () => void;
}

/** Main validates and confirms each operation. A different source always needs a new check. */
export function ConnectTool({ kind, check, connect, added, close }: Props) {
  const mcp = kind === 'mcp';
  const [source, setSource] = useState('');
  const [ticket, setTicket] = useState<KbCheckedSource>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function submit(input: string | null) {
    if (busy) { return; }
    setBusy(true);
    setError('');
    try {
      if (ticket) {
        const result = await connect(ticket.check_id);
        if (result.ok) { added(result.data); }
        else { setError(result.detail); setTicket(undefined); }
      } else {
        const result = await check(kind, input);
        if (result.ok) { setTicket(result.data); }
        else { setError(result.detail); }
      }
    } catch (error_) {
      setError(errorText(error_));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal open title={mcp ? 'Add an MCP connection' : 'Add a skill'} onClose={() => { if (!busy) { close(); } }}>
      <form className="kb-connect-tool" onSubmit={event => { event.preventDefault(); void submit(source.trim()); }}>
        {ticket ? (
          <section>
            <strong>{ticket.name}</strong>
            <p>{ticket.recipient}</p>
            {ticket.trust === 'unverified' && <p>Unverified publisher</p>}
            {ticket.warning && <p>{ticket.warning}</p>}
            {ticket.tools?.length ? <ul>{ticket.tools.map(tool => (
              <li key={tool.name}><code>{tool.name}</code> {tool.description}</li>
            ))}</ul> : null}
          </section>
        ) : (
          <>
            <div className="s51-form"><label><span>{mcp ? 'Command or URL' : 'Skill source URL'}</span>
              <input autoFocus spellCheck={false} value={source} disabled={busy} onChange={event => {
                setSource(event.currentTarget.value); setError('');
              }} placeholder={mcp ? 'npx zotero-mcp  ·  https://mcp.example.com/sse' : 'https://example.com/SKILL.md'} />
            </label></div>
            {!mcp && <Button size="sm" disabled={busy} onClick={() => void submit(null)}>Choose SKILL.md…</Button>}
          </>
        )}
        <p className="kb-shint">{mcp
          ? 'SKAZ asks the server for its tools. Each chat still asks before a tool acts.'
          : 'Skills do not grant permissions or run bundled scripts.'}</p>
        {error && <p role="alert">{error}</p>}
        <footer className="dialog__foot">
          {ticket && <Button disabled={busy} onClick={() => setTicket(undefined)}>Change source</Button>}
          <Button variant="quiet" disabled={busy} onClick={close}>Cancel</Button>
          <Button type="submit" variant="fill" busy={busy} disabled={busy || (!ticket && !source.trim())}>
            {ticket ? 'Add' : 'Check source'}
          </Button>
        </footer>
      </form>
    </Modal>
  );
}
