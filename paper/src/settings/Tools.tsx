import { useState } from 'react';
import { api, Dialog, get, go, Icon, invalidate, send, toast, useData, useRoute } from '../core';
import type { KbExternalItem, KbToolsSettings } from '../types';
import { Failure, useJob } from './controls';

const base = '/kb/settings/tools';

function Add({ kind, close }: {kind: 'mcp'|'skill'; close: () => void}) {
  const { busy, run } = useJob();
  const [source, setSource] = useState('');
  const [name, setName] = useState('');
  const mcp = kind === 'mcp';
  function submit() {
    run(async () => {
      if (!api.checkToolSource || !api.connectToolSource) {throw new Error('The system source picker is unavailable.');}
      // A file path typed in the renderer is not approval to read it. Electron owns the chooser.
      const candidate = source.trim();
      const checked = await api.checkToolSource(kind, !mcp && !/^https:\/\//i.test(candidate) ? null : candidate);
      if (!checked.ok) { if (checked.status !== 499) {throw new Error(checked.detail);} return; }
      const result = await api.connectToolSource(checked.data.check_id);
      if (!result.ok) { if (result.status !== 499) {throw new Error(result.detail);} return; }
      if (name.trim()) {localStorage.setItem('paper.toolName.' + result.data.id, name.trim());}
      invalidate('settings:skills');
      toast(result.data.name + ' added', 'ok');
      close();
    });
  }
  return <Dialog title={mcp ? 'Add an MCP connection' : 'Add a skill'} onClose={() => !busy && close()}>
    <form onSubmit={e => { e.preventDefault(); submit(); }}>
      <div className="s51-form">
        {mcp && <label><span>Name</span><input placeholder="Zotero" autoFocus maxLength={100} value={name} onChange={e => setName(e.target.value)}/></label>}
        <label><span>{mcp ? 'Command or URL' : 'Skill folder or SKILL.md'}</span>
          <input autoFocus={!mcp} value={source} autoComplete="off" spellCheck={false} required={mcp}
            placeholder={mcp ? 'npx zotero-mcp  ·  https://mcp.example.com/sse' : '~/skills/exam-planner'}
            onChange={e => setSource(e.target.value)}/></label>
      </div>
      <p className="t-meta">{mcp ? 'SKAZ asks the server for its tools. Each chat still asks before a tool acts.' :
        'Choose SKILL.md in the next window, or enter an HTTPS URL. Skills do not grant permissions or run bundled scripts.'}</p>
      <div className="dialog__foot"><button type="button" className="btn ghost" onClick={close} disabled={busy}>Cancel</button>
        <button type="submit" className="btn fill" disabled={busy}>Add</button></div>
    </form>
  </Dialog>;
}

function Tool({ item }: {item: KbExternalItem}) {
  const [expanded, setExpanded] = useState(false);
  const { busy, run } = useJob();
  const mcp = item.kind === 'mcp';
  const key = 'paper.toolName.' + item.id;
  const alias = localStorage.getItem(key);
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
      if (alias) {localStorage.setItem(key, alias);}
    }});
    if (alias) {localStorage.removeItem(key);}
  }
  const meta = item.built_in ? 'Built in · Ordinary chat replies' :
    [item.publisher, item.version].filter(Boolean).join(' · ') || item.recipient || item.name;
  return <>
    <div className="set-row s51-tool" data-row={item.id === 'humanizer' ? item.id : 'tool-' + item.id}>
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
      <p>{item.built_in ? 'Writes like a person. Used only in ordinary chat replies. Quotes from sources are never changed.' : item.warning || item.name}</p>
      {mcp && <><p className="s51-tool__ts">{item.tools?.map(t => <code key={t.name} title={t.description}>{t.name}</code>)}</p>
        <p className="t-meta">Runs <code>{item.recipient}</code></p></>}
      <div className="s51-tool__a">
        {mcp && <button type="button" className="btn ghost sm" disabled={busy} onClick={() => run(async () => {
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
  const [adding, setAdding] = useState(false);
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
      <div className="set-list s51-tools">{items?.map(item => <Tool key={item.id} item={item}/>)}</div>
      <p className="s51-sub s51-foot">{mcp ? 'Active connections still follow each chat’s permissions.' : 'Skills do not grant permissions or run bundled scripts.'} Applies to legacy chats only.</p>
    </section>
    {adding && <Add kind={mcp ? 'mcp' : 'skill'} close={() => setAdding(false)}/>}
  </>;
}
