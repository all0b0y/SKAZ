import { useState } from 'react';
import { Dialog } from '../core';
import { accountState, activeAccount, agentLabels, routeProblem, selectAccount, source, usedBy } from './accounts';
import type { Account, AccountList, Agent } from './accounts';
import { useJob } from './controls';

export function Selection({account,agent,data,busy,choose}:{
  account:Account;agent:Agent;data:AccountList;busy:boolean;choose:()=>void;
}) {
  const current=activeAccount(data,agent,account.provider);
  const selected=current?.id===account.id;
  const name=agentLabels[agent];
  const state=accountState(account,agent);
  const problem=routeProblem(data,agent,account.provider);
  const requested=problem || (current && accountState(current,agent)!=='ok');
  return <div className="p54-choice">
    <span>{selected ? (requested?'Requested for ':'Selected for ')+name+' · '+source(account) :
      current ? name+' · '+source(current)+(requested?' not applied':' selected') : name+' · No selection'}</span>
    {problem && <small role="alert">{problem}</small>}
    {state!=='ok' && <small>{state==='refused' ? 'Connection refused' : 'Not verified'}</small>}
    {selected && problem && state==='ok' &&
      <button type="button" className="btn line sm" disabled={busy} onClick={choose}>
        Retry selection for {name}
      </button>}
    {!selected && state==='ok' &&
      <button type="button" className="btn line sm" disabled={busy} onClick={choose}>
        Use {account.label} for {name}
      </button>}
  </div>;
}

export function SignInResult({snapshot,agent,provider,label,close}:{
  snapshot:AccountList;agent:Agent;provider:string;label:string;close:()=>void;
}) {
  const row=snapshot.accounts.find(item=>!item.external_agent && item.provider===provider && item.kind==='signin' &&
    usedBy(snapshot,item.id).includes(agent));
  const verified=row && accountState(row,agent)==='ok';
  const title=verified ? 'Signed in to '+label : label+' sign-in not verified';
  return <AccountResult snapshot={snapshot} id={row?.id} agents={[agent]} title={title} close={close}/>;
}

export function AccountResult({snapshot,agents,id,title,close}:{
  snapshot:AccountList;agents:Array<Agent>;id?:string;title:string;close:()=>void;
}) {
  const [data,set]=useState(snapshot);
  const [failed,fail]=useState(false);
  const {busy,run}=useJob();
  const row=data.accounts.find(item=>item.id===id);
  async function choose(agent:Agent,account:Account) {
    try {set(await selectAccount(data,agent,account));}
    catch {fail(true);}
  }
  return <Dialog title={title} hideTitle onClose={()=>{if (!busy) {close();}}}>
    <b>{title}</b>
    {failed || !row ? <p role="alert">Could not confirm the selection. Check Accounts before sending.</p> :
      agents.map(agent=><Selection key={agent} data={data} agent={agent} account={row} busy={busy}
        choose={()=>run(()=>choose(agent,row))}/>)}
    <p className="p54-note">{row?.kind==='signin' && 'Each agent has a separate sign-in. '}Changing the selection affects new requests.</p>
    <button type="button" className="btn fill" disabled={busy} onClick={close}>Done</button>
  </Dialog>;
}
