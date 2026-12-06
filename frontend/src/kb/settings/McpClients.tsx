import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { KbIssuedMcpClient, KbMcpClients } from '../../api/kb/types.gen';
import { copyToClipboard } from '../../lib/clipboard';
import { errorText } from '../api/client';
import { useServices } from '../state/context';
import { Button } from '../ui';
import { FileToolDialog } from '../ui/FileToolDialog';
import { PageControls, useCursorPage } from '../ui/cursorPage';

export function McpClients() {
  const [open, setOpen] = useState(false);
  return <div className="kb-tools-entry">
    <div className="kb-tools-heading"><div><h4>Access to SKAZ</h4>
      <p>Choose what an agent on this computer can read and whether it can manage its own chats.</p></div>
      <Button size="sm" aria-expanded={open} onClick={() => setOpen(!open)}>External MCP clients</Button>
    </div>
    {open && <ClientGrants />}
  </div>;
}

function ClientGrants() {
  const { client } = useServices();
  const [data, setData] = useState<KbMcpClients | null>(null);
  const [loadVersion, retry] = useState(0);
  const [error, setError] = useState('');
  const [revokeId, setRevokeId] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [issued, setIssued] = useState<KbIssuedMcpClient | null>(null);
  const [addressCopied, setAddressCopied] = useState(false);
  useEffect(() => {
    let live = true;
    void client.call('GET /kb/settings/mcp-clients').then(value => {
      if (live) { setData(value); }
    }, (error_: unknown) => { if (live) { setError(errorText(error_)); } });
    return () => { live = false; };
  }, [client, loadVersion]);

  async function revoke(id: string) {
    if (revokeId !== null) { return; }
    setRevokeId(id);
    setError('');
    try {
      await client.call('DELETE /kb/settings/mcp-clients/{grant_id}', { path: { grant_id: id } });
      setData(current => current && { ...current, clients: current.clients.filter(grant => grant.id !== id) });
    } catch (error_) { setError(errorText(error_)); }
    finally { setRevokeId(null); }
  }

  async function copyAddress() {
    setError('');
    try {
      const current = await client.call('GET /kb/settings/mcp-clients');
      if (!await copyToClipboard(current.url)) { throw new Error('Could not copy the server URL.'); }
      setAddressCopied(true);
    } catch (error_) { setError(errorText(error_)); }
  }

  return <>
    {error && <p role="alert">{error}</p>}
    {!data && (error ? <Button size="sm" onClick={() => { setError(''); retry(n => n + 1); }}>Retry</Button>
      : <p role="status">Loading access…</p>)}
    {data && <>
      <p className="kb-shint">Read access does not let a client start chats, write to the wiki or use your connections.</p>
      {data.clients.length === 0 && <p>No clients have access.</p>}
      {data.clients.map(grant => <div key={grant.id} className="kb-tools-row kb-tools-entry">
        <div className="kb-tools-name"><strong>{grant.name}</strong>
          <div>{!grant.available ? 'Paused: its library is not open' : grant.chat_control ? 'Read and chat access' : 'Read access'} · {grant.material_ids.length} selected {grant.material_ids.length === 1 ? 'material' : 'materials'}</div>
        </div>
        <Button size="sm" aria-label={`Revoke ${grant.name}`} busy={revokeId === grant.id} disabled={revokeId !== null}
          onClick={() => void revoke(grant.id)}>Revoke</Button>
      </div>)}
      {!data.library_id && <p className="kb-shint">Connect a library before granting access.</p>}
      <div className="kb-tools-actions">
        <Button size="sm" disabled={!data.library_id || revokeId !== null} onClick={() => setAdding(true)}>Add client</Button>
        <Button size="sm" onClick={() => void copyAddress()}>{addressCopied ? 'Copy current URL again' : 'Copy current URL'}</Button>
      </div>
      <p className="kb-shint">The URL can change when SKAZ restarts. The client’s token stays valid until revoked.</p>
    </>}
    {adding && data?.library_id && <GrantDialog libraryId={data.library_id} close={() => setAdding(false)}
      onIssued={value => {
        const { id, name, material_ids, available, chat_control, url } = value;
        setData(current => current && { ...current, url, clients: [...current.clients, { id, name, material_ids, available, chat_control }] });
        setAdding(false);
        setIssued(value);
      }} />}
    {issued && <Credentials grant={issued} close={() => setIssued(null)} />}
  </>;
}

function GrantDialog({ libraryId, close, onIssued }: {
  libraryId: string; close: () => void; onIssued: (issued: KbIssuedMcpClient) => void;
}) {
  const { client } = useServices();
  const [name, setName] = useState('');
  const [selected, setSelected] = useState<Array<string>>([]);
  const [control, setControl] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef(false);
  const page = useCursorPage(libraryId, null, true,
    (cursor, limit) => client.materialPage({ ...cursor, limit }), item => ({ after_key: item.created_at, after_id: item.id }));
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (pending.current || !name.trim() || !selected.length) { return; }
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      onIssued(await client.call('POST /kb/settings/mcp-clients', {
        body: { library_id: libraryId, name: name.trim(), material_ids: selected, chat_control: control },
      }));
    } catch (error_) { setError(errorText(error_)); }
    finally { pending.current = false; setBusy(false); }
  }
  return <FileToolDialog title="Grant MCP access" close={() => { if (!pending.current) { close(); } }}>
    <form onSubmit={event => void submit(event)}>
      <label>Client name<input autoFocus maxLength={80} value={name} onChange={event => setName(event.target.value)} disabled={busy} /></label>
      <fieldset className="kb-mcp-materials" disabled={busy}>
        <legend>Materials this client may read</legend>
        {page.loading && <p role="status">Loading materials…</p>}
        {page.error && <p role="alert">{page.error} <Button size="sm" onClick={page.reload}>Retry</Button></p>}
        {page.loaded && !page.rows.length && <p>No materials to grant.</p>}
        <div className="kb-mcp-material-list">
          {page.rows.map(item => <label key={item.id}><input type="checkbox" checked={selected.includes(item.id)}
            disabled={selected.length >= 100 && !selected.includes(item.id)}
            onChange={event => setSelected(ids => event.target.checked ? [...ids, item.id] : ids.filter(id => id !== item.id))} />
            {item.title}</label>)}
        </div>
        <PageControls label="Materials" page={page} />
      </fieldset>
      <p className="kb-shint" aria-live="polite">{selected.length} selected{selected.length === 100 ? ' (limit reached)' : ''}.</p>
      <label><input type="checkbox" checked={control} disabled={busy}
        onChange={event => setControl(event.target.checked)} /> Manage separate client chats</label>
      <p className="kb-shint">The client can open its own chats and read their replies. It cannot read your other chats or use your personal connections. A task starts only with an isolated agent.</p>
      {error && <p role="alert">{error}</p>}
      <footer><Button onClick={close} disabled={busy}>Cancel</Button>
        <Button type="submit" variant="fill" disabled={busy || !name.trim() || !selected.length} busy={busy}>{control ? 'Grant read and chat access' : 'Grant read access'}</Button></footer>
    </form>
  </FileToolDialog>;
}

function Credentials({ grant, close }: { grant: KbIssuedMcpClient; close: () => void }) {
  const [status, setStatus] = useState('');
  const [revealed, setRevealed] = useState(false);
  async function copy(value: string) {
    setStatus(await copyToClipboard(value) ? 'Copied.' : 'Could not copy. Select and copy the value instead.');
  }
  return <FileToolDialog title="Connect MCP client" close={close}>
    <p>In your local MCP client, choose Streamable HTTP and use this URL and bearer token. Keep the token private. It is shown only once.</p>
    <label>Server URL<input readOnly value={grant.url} /></label>
    <Button size="sm" onClick={() => void copy(grant.url)}>Copy URL</Button>
    <label>Bearer token<input readOnly type={revealed ? 'text' : 'password'} value={grant.token} autoComplete="off" /></label>
    <div className="kb-tools-actions">
      <Button size="sm" onClick={() => setRevealed(!revealed)}>{revealed ? 'Hide token' : 'Show token'}</Button>
      <Button size="sm" onClick={() => void copy(grant.token)}>Copy token</Button>
    </div>
    {status && <p role="status">{status}</p>}
    <footer><Button variant="fill" onClick={close}>Done</Button></footer>
  </FileToolDialog>;
}
