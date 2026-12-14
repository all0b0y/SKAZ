import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import type { KbExternalItem, KbToolsSettings } from '../../api/kb/types.gen';
import { errorText } from '../api/client';
import { useServices, useSettings } from '../state/context';
import { Button } from '../ui';
import { ConnectTool } from './ConnectTool';
import { ToolSourceDialog } from './ToolSourceDialog';

import type { ToolKind } from './ToolTabs';
import './tools.css';

export function ToolsSettings({ humanizerDetails }: { humanizerDetails: ReactNode }) {
  const { bridge, client, settings } = useServices();
  const native = !!bridge.bbChat;
  const canAdd = !!(bridge.checkToolSource && bridge.connectToolSource) || !native;
  const humanizer = useSettings(s => s.skills.value?.skills.find(x => x.id === 'humanizer'));
  const [data, setData] = useState<KbToolsSettings | null>(null);
  const [kind, setKind] = useState<ToolKind>('mcp');
  const [adding, setAdding] = useState(false);
  const [expanded, setExpanded] = useState<Array<string>>([]);
  const [refreshing, setRefreshing] = useState<Array<string>>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');

  const mcp = kind === 'mcp';
  const group = mcp ? 'mcp' : 'skills';

  useEffect(() => {
    let live = true;
    client.call('GET /kb/settings/tools').then(value => { if (live) { setData(value); } },
      (error_: unknown) => { if (live) { setError(errorText(error_)); } });
    return () => { live = false; };
  }, [client]);

  function update(item: KbExternalItem, remove = false) {
    const key = item.kind === 'mcp' ? 'mcp' : 'skills';
    setData(previous => {
      if (!previous) { return previous; }
      const list = previous[key];
      const next = remove ? list.filter(x => x.id !== item.id)
        : list.map(x => x.id === item.id ? { ...x, active: item.active } : x);
      return { ...previous, [key]: next };
    });
  }

  async function change(item: KbExternalItem, remove = false) {
    setBusy(item.id); setError('');
    try {
      if (remove) {
        await client.call('DELETE /kb/settings/tools/{item_id}', { path: { item_id: item.id } });
        update(item, true);
      } else if (item.built_in && item.id === 'humanizer') {
        const res = await settings.getState().setSkillEnabled(item.id, !item.active);
        if (!res.ok) { throw new Error(res.error); }
        update({ ...item, active: !item.active });
      } else {
        update(await client.call('PATCH /kb/settings/tools/{item_id}', { path: { item_id: item.id }, body: { active: !item.active } }));
      }
    } catch (error_) { setError(errorText(error_)); } finally { setBusy(''); }
  }

  async function refreshTools(id: string) {
    if (refreshing.includes(id)) { return; }
    setRefreshing(current => [...current, id]);
    setError('');
    try {
      const refreshed = await client.call('POST /kb/settings/tools/{item_id}/refresh', { path: { item_id: id } });
      setData(current => current && {
        ...current,
        mcp: current.mcp.map(item => item.id === id ? { ...item, tools: refreshed.tools } : item),
      });
    } catch (error_) {
      setError(errorText(error_));
    } finally {
      setRefreshing(current => current.filter(itemId => itemId !== id));
    }
  }
  return <div className="kb-tools">
    {error&&<p role="alert">{error}</p>}
    {!data&&!error&&<p role="status">Loading tools…</p>}
    {(['skill','mcp'] as const).map(section=>{
      const mcp=section==='mcp', group=mcp?'mcp':'skills';
      return <section key={section} className="set-g" aria-label={mcp?'MCP':'Skills'}>
      <header className="s51-pv__h"><div><h4 className="set-grp">{mcp ? 'Connections' : 'Installed skills'}</h4>
        <p className="s51-sub">{mcp
          ? (!canAdd ? 'Manage saved connections. Set up new MCP servers in your agent’s configuration.' : 'Apps your agent can work with.')
          : 'Instructions your agent can use for a task.'}</p></div>
        {canAdd && <Button size="sm" disabled={!data} onClick={() => {setKind(section);setAdding(true);}}>{mcp ? 'Add MCP' : 'Add skill'}</Button>}
      </header>


      {data && !data[group].length && <div className="kb-tools-empty"><b>{mcp ? 'No connections yet' : 'No skills installed'}</b>
        {canAdd && <p>{mcp ? 'Add an MCP server to see its tools here.' : 'Add a skill to use its instructions.'}</p>}</div>}
      <div className="set-list">{data?.[group].map(record => {
        const item = record.built_in && humanizer ? { ...record, active: humanizer.enabled } : record;
        const open = expanded.includes(item.id), tools = item.tools ?? [];
        const loadingTools = refreshing.includes(item.id);
        return <div key={item.id} className="set-row s51-tool" role="group" aria-label={item.name}>

            <div className="set-row__l"><b>{item.name}</b>
              <small>{item.built_in ? 'Built in · Ordinary chat replies'
                : [item.publisher, item.version].filter(Boolean).join(' · ') || item.recipient || item.url}</small>
            </div>
            <div className="set-row__c"><Button size="sm" variant="quiet" aria-expanded={open} onClick={() => {
                setExpanded(old => open ? old.filter(id => id !== item.id) : [...old, item.id]);
                if (!open && mcp && item.active && !/^(?:npx|uvx) /.test(item.recipient ?? '')) {
                  void refreshTools(item.id);
                }
              }}>
                {mcp ? tools.length + (tools.length === 1 ? ' tool' : ' tools') : 'Details'}</Button>
            <button type="button" className="s51-tog" role="switch" aria-label={item.name} aria-checked={item.active}
              disabled={!!busy} onClick={() => void change(item)}><span>{item.active ? 'Active' : 'Inactive'}</span><i aria-hidden="true" /></button>
          </div>
          {open && <div className="kb-tools-detail">
            {item.built_in ? humanizerDetails : <>
              {item.warning && <p>{item.warning}</p>}
              <p>{item.recipient || item.url}</p>
              {mcp && <ul>{tools.map(tool => <li key={tool.name}><code>{tool.name}</code> {tool.description}</li>)}</ul>}
              <div className="kb-tools-actions">
                {mcp && <Button size="sm" busy={loadingTools} disabled={!item.active || loadingTools}
                  onClick={() => void refreshTools(item.id)}>Refresh tools</Button>}
                <Button size="sm" disabled={!!busy} onClick={() => void change(item, true)}>{mcp ? 'Remove connection' : 'Remove skill'}</Button>
              </div>
            </>}
          </div>}
        </div>;
      })}</div>
      <p className="kb-shint">{mcp
        ? (native ? 'Chats use the MCP servers configured in the selected agent.' : 'Active connections still follow each chat’s permissions.')
        : 'Skills do not grant permissions or run bundled scripts.'}</p>
    </section>;})}
    {adding && (bridge.checkToolSource && bridge.connectToolSource
      ? <ConnectTool kind={kind} check={bridge.checkToolSource} connect={bridge.connectToolSource}
        close={() => setAdding(false)} added={(item) => {
          setData(old => old && { ...old, [group]: [...old[group], item] });
          setError('');
          setAdding(false);
        }} />
      : <ToolSourceDialog kind={kind} close={() => setAdding(false)} />)}
  </div>;
}
