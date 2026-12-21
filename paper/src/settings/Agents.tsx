import { Fragment, useState } from 'react';
import { Brand, get, Icon, send, useData, useRoute } from '../core';
import { AnimalLoader } from '../shared/AnimalLoader';
import type { KbAgentUpdates } from '../types';
import { isEngine } from '../composer/models';
import { AROW } from './paperObjects';
import { updateHint } from './catalog';
import { actionLabels, AgentSetup, taskFor } from './AgentSetup';
import { Failure, Row, Switch, useJob } from './controls';
import { statusLabel, statusOf, useModels } from './providers';
import { agentLabels, agents, assigned, useAccounts } from './accounts';
import type { AccountList, Agent } from './accounts';
import { AccountModels } from './AccountModels';
import type { Scope } from './AccountModels';
import { Accounts } from './AccountsPanel';
import './accounts.css';

type Catalog = ReturnType<typeof useModels>;

function AgentRows({catalog,initial,data,models}: {
  catalog:Catalog;initial?:string;data?:AccountList;models:(scope:Scope)=>void;
}) {
  const updates = useData('settings:updates', () => get<KbAgentUpdates>('/kb/agents/updates'));
  const [expanded,setExpanded] = useState<string|undefined>(initial);
  const {busy,run} = useJob();
  function toggle(agent:Agent) {setExpanded(expanded===agent ? undefined : agent);}
  return <>
    <h2>Agents</h2><p>The programs that run your chats.</p>
    <Failure {...catalog.statuses}/>
    {agents.map(agent=>{
      const name=agentLabels[agent];
      const status=statusOf(catalog.statuses.data,agent);
      const uses=data ? assigned(data,agent).map(a=>a.label) : [];
      const task=taskFor(status);
      const ready=status?.enabled && status.health==='ready';
      const text=task==='update'?'Update ready':ready?'Ready'+(uses.length?' · uses '+uses.join(', then '):''):
        catalog.statuses.loading && !status ? 'Checking…' : statusLabel(status);
      return <Fragment key={agent}>
        <div className="p54-r" data-row={AROW[agent]}>
          <Brand name={agent}/><div><b>{name}</b><small>{text}</small></div>
          <div className="a">
            {task==='manage' ?
              <button type="button" className="btn ghost sm" onClick={()=>models({agent})}>Models</button> :
              <button type="button" className="btn sm" aria-expanded={expanded===agent} onClick={()=>toggle(agent)}>{actionLabels[task]}</button>}
            <button type="button" className="ib sm" aria-label={'More for '+name} aria-expanded={expanded===agent}
              onClick={()=>toggle(agent)}><Icon name="ellipsis"/></button>
          </div>
        </div>
        {expanded===agent && <div className="a50-in"><AgentSetup engine={agent}/></div>}
      </Fragment>;
    })}
    {updates.data && <Row id="agent-updates" label="Check for agent updates automatically" hint={updateHint}>
      <Switch label="Check for agent updates" value={updates.data.auto} disabled={busy || updates.loading}
        onChange={auto=>run(async()=>{await send('PUT','/kb/agents/updates/settings',{auto});updates.reload();})}/>
    </Row>}
    <Failure {...updates}/>
  </>;
}

function SettingsBody({account,row,agent}:{account?:string;row?:string;agent?:string}) {
  const catalog=useModels();
  const accounts=useAccounts();
  const modelLink=row==='pv-hide' || row==='pv-find' || row==='pv-ollama';
  const [scope,models]=useState<Scope|undefined>(modelLink ? {
    agent:isEngine(agent)?agent:undefined,provider:row==='pv-ollama'?'ollama':undefined,
  } : undefined);
  const [target,open]=useState(account);
  return <div className="p54 set-g" data-row={modelLink?row:undefined}>
    <h2>Accounts</h2><p>Sign in or paste a key once. Any agent you allow can use it.</p>
    <Failure {...accounts}/>
    {!scope && ((!accounts.data && accounts.loading) || (!catalog.statuses.data && catalog.statuses.loading)) &&
      <AnimalLoader size="panel" label="Checking accounts and agents…"/>}
    {accounts.data && <Accounts data={accounts.data} catalog={catalog} target={target} open={open} models={models}/>}
    <AgentRows initial={modelLink?undefined:agent} data={accounts.data} catalog={catalog} models={models}/>
    {scope && <AccountModels catalog={catalog} scope={scope} onClose={()=>models(undefined)}
      add={()=>{models(undefined);open('add');}}/>}
  </div>;
}

export default function Agents() {
  const {p}=useRoute();
  return <SettingsBody key={JSON.stringify([p.account,p.row,p.agent])} account={p.account} row={p.row} agent={p.agent}/>;
}
