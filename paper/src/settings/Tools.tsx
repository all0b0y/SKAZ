import { useState } from 'react';
import { api, Dialog, get, go, Icon, invalidate, send, toast, useData, useRoute } from '../core';
import { AnimalLoader } from '../shared/AnimalLoader';
import type { KbExternalItem, KbToolsSettings } from '../types';
import { Failure, useJob } from './controls';

const base = '/kb/settings/tools';

function Add({ kind, close }: {kind: 'mcp'|'skill'; close: () => void}) {
  const { busy, run } = useJob();
  const [source, setSource] = useState('');
  const [name, setName] = useState('');
  const mcp = kind === 'mcp';
  function submit(choose = false) {
    run(async () => {
      if (!api.checkToolSource || !api.connectToolSource) {throw new Error('The system source picker is unavailable.');}
      const candidate = source.trim();
      const checked = await api.checkToolSource(kind, choose ? null : candidate);
      if (!checked.ok) { if (checked.status !== 499) {throw new Error(checked.detail);} return; }
      const result = await api.connectToolSource(checked.data.check_id);
      if (!result.ok) { if (result.status !== 499) {throw new Error(result.detail);} return; }
      if (mcp && name.trim()) {
        try {await send('PATCH',base + '/' + encodeURIComponent(result.data.id), {alias:name.trim()});}
        catch {
          invalidate('settings:skills');
          close();
          throw new Error('Connection added. Save its name in connection details.');
        }
      }
      invalidate('settings:skills');
      toast((name.trim() || result.data.name) + ' added', 'ok');
      close();
    });
  }
  return <Dialog title={mcp ? 'Add an MCP connection' : 'Add a skill'} onClose={() => !busy && close()}>
    <form onSubmit={e => { e.preventDefault(); submit(); }}>
      <div className="s51-form">
        {mcp && <label><span>Name</span><input placeholder="Zotero" autoFocus maxLength={100} value={name} onChange={e => setName(e.target.value)}/></label>}
        <label><span>{mcp ? 'Command or URL' : 'Skill folder, SKILL.md or HTTPS URL'}</span>
          <input autoFocus={!mcp} value={source} autoComplete="off" spellCheck={false} required
            placeholder={mcp ? 'npx zotero-mcp  ·  https://mcp.example.com/mcp' : '~/skills/exam-planner'}
            onChange={e => setSource(e.target.value)}/></label>
      </div>
      <p className="t-meta">{mcp ? 'Use a Streamable HTTP URL or a local command. SKAZ asks the server for its tools. Each chat still asks before a tool acts.' :
        'Enter a path or URL, or choose a local file. Skills do not grant permissions or run bundled scripts.'}</p>
      <div className="dialog__foot">
        {busy && <span role="status" aria-label="Checking source"><AnimalLoader size="inline"/></span>}
        <button type="button" className="btn ghost" onClick={close} disabled={busy}>Cancel</button>
        {!mcp && <button type="button" className="btn line" disabled={busy} onClick={() => submit(true)}>Choose SKILL.md…</button>}
        <button type="submit" className="btn fill" disabled={busy || !source.trim()}>Add</button></div>
    </form>
  </Dialog>;
}

function Tool({ item }: {item: KbExternalItem}) {
  const {p} = useRoute();
  const row = item.id === 'humanizer' ? item.id : 'tool-' + item.id;
  const [expanded, setExpanded] = useState(p.row === row);
  const { busy, run } = useJob();
  const mcp = item.kind === 'mcp';
  const key = 'paper.toolName.' + item.id;
  const legacy = localStorage.getItem(key);
  const alias = item.alias || legacy;
  const [draft, setDraft] = useState(alias ?? '');
  const name = alias || item.name;
  const count = item.tools?.length ?? 0;
  const path = base + '/' + encodeURIComponent(item.id);
  async function remove() {
    const target = '/kb/paper/tools/' + encodeURIComponent(item.id);
    const {undo_id} = await send<{undo_id:string}>('DELETE', target);
    invalidate('settings:skills');
    toast('«' + name + '» removed', 'info', {label:'Undo', onClick:async () => {
      await send('POST', target + '/undo', {undo_id});
      invalidate('settings:skills');
      if (legacy) {localStorage.setItem(key, legacy);}
    }});
    if (alias) {localStorage.removeItem(key);}
  }
  const meta = item.built_in ? 'Built in · Ordinary chat replies' :
    [mcp && alias ? item.name : item.description, item.publisher, item.version].filter(Boolean).join(' · ') || item.recipient || item.name;
  return <>
    <div className="set-row s51-tool" data-row={row}>
      <div className="set-row__l"><b>{name}</b><small>{meta}</small></div>
      <div className="set-row__c"><button type="button" className="btn ghost sm" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        {mcp ? count + (count === 1 ? ' tool' : ' tools') : 'Details'}</button>
        <button type="button" className="s51-tog" role="switch" aria-checked={item.active} aria-label={name} disabled={busy}
          onClick={() => run(async () => {
            await send('PATCH',path,{active:!item.active});
            invalidate('settings:skills');
          })}><span>{item.active ? 'Active':'Inactive'}</span><i aria-hidden="true"/></button>
      </div>
    </div>
    {expanded && <div className="s51-tool__d">
      <p>{item.built_in ? 'Writes like a person. Used only in ordinary chat replies. Quotes from sources are never changed.' : item.description || item.name}</p>
      {item.warning && <p>{item.warning}</p>}
      {mcp && <>
        <p className="t-meta">Server <bdi>{item.name}</bdi> · <code>{item.id}</code></p>
        <div className="s51-form"><label>Name in SKAZ<input maxLength={100} value={draft} onChange={event => setDraft(event.target.value)}/></label></div>
        <button type="button" className="btn ghost sm" disabled={busy || draft.trim() === (item.alias ?? '') && !legacy} onClick={() => run(async () => {
          await send('PATCH',path,{alias:draft.trim()});
          localStorage.removeItem(key);
          invalidate('settings:skills');
          toast('Name updated', 'ok');
        })}>Save name</button>
        {legacy && !item.alias && <p className="t-meta">Save this local name to make it available in chats.</p>}
        {draft.trim() !== (item.alias ?? '') && <p className="t-meta">Saving a new name resets chat permissions.</p>}
      </>}
      {mcp && <><p className="s51-tool__ts">{item.tools?.map(t => <code key={t.name} title={t.description}>{t.name}</code>)}</p>
        <p className="t-meta">Runs <code>{item.recipient}</code></p>
        {!item.active && <p className="t-meta">Activate this connection to refresh its tools.</p>}</>}
      <div className="s51-tool__a">
        {mcp && <button type="button" className="btn ghost sm" disabled={busy} onClick={() => run(async () => {
          await send('PATCH',path,{revoke:true});
          invalidate('settings:skills');
          toast('Chat permissions revoked', 'ok');
        })}>Revoke permissions in all chats</button>}
        {mcp && <button type="button" className="btn ghost sm" disabled={busy || !item.active} onClick={() => run(async () => {
          await send('POST',path + '/refresh'); invalidate('settings:skills'); toast('Tools refreshed','ok');
        })}><Icon name="refresh-cw"/>Refresh tools</button>}
        {!item.built_in && <button type="button" className="btn ghost sm s51-danger" disabled={busy} onClick={() => run(remove)}>
          {mcp ? 'Remove connection' : 'Remove skill'}</button>}
      </div>
    </div>}
  </>;
}

export default function Tools() {
  const {p} = useRoute();
  const tools = useData('settings:skills', () => get<KbToolsSettings>(base));
  const [adding, setAdding] = useState(p.setup === (p.tt === 'skills' ? 'skill' : 'mcp'));
  const mcp = p.tt !== 'skills';
  const items = mcp ? tools.data?.mcp : tools.data?.skills;
  return <>
    <div className="s51-tt"><div className="seg set-seg" role="tablist" aria-label="Kind">
      {([['mcp','Connections'],['skills','Skills']] as const).map(([v,label]) => <button type="button" key={v} role="tab"
        aria-selected={mcp === (v === 'mcp')} aria-checked={mcp === (v === 'mcp')} onClick={() => go('settings',{tab:'skills',tt:v})}>
        {label}<span className="tnum">{tools.data?.[v].length ?? '—'}</span></button>)}
    </div></div>
    <Failure {...tools}/>
    <section className="set-g" data-row={mcp ? 'connections':'installed'}>
      <div className="s51-pv__h"><div><h3 className="set-grp">{mcp ? 'Connections':'Installed skills'}</h3>
        <p className="s51-sub">{mcp ? 'Apps your agent can work with.' : 'Instructions your agent can use for a task.'}</p></div>
        <button type="button" className="btn line sm" onClick={() => setAdding(true)}><Icon name="plus"/>{mcp ? 'Add MCP':'Add skill'}</button>
      </div>
      {!tools.data && !tools.error && <AnimalLoader size="panel" label={mcp ? 'Loading connections…' : 'Loading skills…'}/>}
      <div className="set-list s51-tools">{items?.map(item => <Tool key={item.id + ':' + (p.row ?? '')} item={item}/>)}</div>
      <p className="s51-sub s51-foot">{mcp ? 'Chat permissions apply to one connection and one action. Deactivating a connection revokes them.' : 'Skills do not grant permissions or run bundled scripts.'}</p>
    </section>
    {adding && <Add kind={mcp ? 'mcp' : 'skill'} close={() => setAdding(false)}/>}
  </>;
}
