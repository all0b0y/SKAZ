import { useState } from 'react';
import { Brand, Dialog, Icon } from '../core';
import { AccountForm, PickProvider, ProviderMark, Who } from './AccountForm';
import { modelsFor } from './AccountModels';
import type { Scope } from './AccountModels';
import { AccountSignIn } from './AgentSetup';
import { accountState, addAccount, agentLabels, agents, checkAccount, impact, removeAccount, signInAgain, toggleAccount, usedBy } from './accounts';
import type { Account, AccountList, Agent, Provider } from './accounts';
import { useJob } from './controls';
import type { useModels } from './providers';

type Catalog=ReturnType<typeof useModels>;
type SignIn={provider:Provider;agent:Agent};
type Props={
  data:AccountList;catalog:Catalog;target?:string;open:(id?:string)=>void;models:(scope:Scope)=>void;
};

function checkedAt(account:Account,full=false) {
  if (!account.checked_at) {return full?'Not checked':'';}
  const date=new Date(account.checked_at);
  if (!Number.isFinite(date.getTime())) {return full?'Not checked':'';}
  if (date.toDateString()!==new Date().toDateString()) {
    return date.toLocaleDateString('en-GB',{day:'numeric',month:'short',year:'numeric'});
  }
  return full?'Today, '+date.toLocaleTimeString('en-GB',{hour:'2-digit',minute:'2-digit'}):'today';
}

function summary(account:Account,count:number) {
  if (account.external_agent) {return 'Added in '+agentLabels[account.external_agent];}
  if (account.state==='refused') {
    return account.kind==='key'?'The key was refused. Nothing is sent to it.':
      account.kind==='signin'?'Sign in again.':'Could not connect to this address.';
  }
  if (account.kind==='signin') {return 'Signed in in the browser';}
  if (account.kind==='local') {return 'On this computer · '+count+(count===1?' model':' models');}
  const date=checkedAt(account);
  const state=account.state==='ok'?'works'+(date?', checked '+date:''):'not checked';
  return (account.key_last4?'Key ends in '+account.key_last4:'Key')+' · '+state;
}

function matches(catalog:Catalog,scope:Scope) {
  return modelsFor(catalog,scope).flatMap(p=>p.models);
}

function Detail({account,data,catalog,provider,models,close,replace,check,toggle,remove,busy}:{
  account:Account;data:AccountList;catalog:Catalog;provider?:Provider;models:Props['models'];
  close:()=>void;replace:()=>void;check:()=>void;toggle:(agent:Agent)=>void;remove:()=>void;busy:boolean;
}) {
  const users=usedBy(data,account.id);
  const scope={account,agents:users};
  const list=matches(catalog,scope);
  const external=account.external_agent;
  const key=account.kind==='key';
  const signin=account.kind==='signin';
  const retry=signInAgain(data,account);
  return <Dialog title={account.label} hideTitle onClose={close}>
    <div style={{display:'flex',alignItems:'center',gap:12}}>
      <span style={{width:22}}><ProviderMark id={account.provider}/></span>
      <b style={{fontSize:15.5,flex:1}}>{account.label}</b>
      <button type="button" className="ib sm" aria-label="Close" onClick={close}><Icon name="x"/></button>
    </div>
    <dl className="b54-gl" style={{margin:'14px 0 18px'}}>
      <dt>{key?'Key':signin?'Sign-in':'Address'}</dt>
      <dd>{external ? 'Added in '+agentLabels[external] : key ? (account.key_last4?'ends in '+account.key_last4:'Key') :
        signin ? 'Signed in in the browser' : account.base_url}
        {!signin && provider && <button type="button" className="b54-more" style={{margin:'0 0 0 8px'}}
          onClick={replace}>{external?'Add an account':'Replace'}</button>}
      </dd>
      {!external && <><dt>Last check</dt><dd>{checkedAt(account,true)}
        <button type="button" className="b54-more" style={{margin:'0 0 0 8px'}} disabled={busy} onClick={check}>Check now</button>
      </dd></>}
      <dt>Models</dt><dd>{list.length} available, {list.filter(m=>m.visible).length} shown
        {list.length>0 && <button type="button" className="b54-more" style={{margin:'0 0 0 8px'}}
          onClick={()=>{close();models(scope);}}>Choose</button>}
      </dd>
    </dl>
    {(retry || account.state==='refused') && <p role="alert">{retry || summary(account,list.length)}</p>}
    <b style={{display:'block',marginBottom:8,fontSize:13}}>Used by</b>
    {provider && !signin && !external ?
      <Who provider={provider} selected={users} onToggle={toggle} busy={busy}/> :
      <p>{users.map(a=>agentLabels[a]).join(', ')}</p>}
    <div style={{marginTop:18,paddingTop:14,borderTop:'1px solid var(--kb-line)'}}>
      <button type="button" className="btn danger sm" disabled={busy} onClick={remove}>
        {external ? 'Remove from '+agentLabels[external] : 'Remove account'}</button>
      <p style={{marginTop:8,color:'var(--kb-muted)',fontSize:13}}>{external ?
        agentLabels[external]+' on this computer forgets this '+(key?'key':'sign-in')+', also outside SKAZ.' :
        impact(data,account)}</p>
    </div>
  </Dialog>;
}

function Cell({account,agent,provider,on,busy,toggle,signin,add}:{
  account:Account;agent:Agent;provider?:Provider;on:boolean;busy:boolean;
  toggle:()=>void;signin:()=>void;add:()=>void;
}) {
  const name=agentLabels[agent];
  const label=account.label+' in '+name;
  if (on && (account.external_agent || (account.kind==='signin' && accountState(account,agent)!=='refused'))) {
    return <span className="p54-ck" role="img" aria-label={label} data-used=""><Icon name="check"/></span>;
  }
  if (!provider?.agents.includes(agent)) {return <span style={{fontSize:12.5,color:'var(--kb-muted)'}}>can’t</span>;}
  if (account.kind==='signin') {
    return <button type="button" className="btn ghost sm" disabled={busy} aria-label={'Sign in to '+account.label+' for '+name}
      onClick={signin}>Sign in</button>;
  }
  if (account.external_agent) {
    return <button type="button" className="btn ghost sm" disabled={busy} onClick={add}>Add key</button>;
  }
  return <button type="button" className="p54-ck" role="checkbox" aria-checked={on} aria-label={label}
    disabled={busy} onClick={toggle}><Icon name="check"/></button>;
}

export function Accounts({data,catalog,target,open,models}:Props) {
  const {busy,run}=useJob();
  const [form,edit]=useState<{provider:Provider;account?:Account;initial?:Agent}>();
  const [login,signin]=useState<SignIn>();
  const [success,done]=useState<SignIn>();
  const [choice,choose]=useState<Provider>();
  const providers=new Map(data.providers.map(p=>[p.id,p]));
  const current=data.accounts.find(a=>a.id===target);
  const provider=current && providers.get(current.provider);
  function close() {open();edit(undefined);choose(undefined);signin(undefined);done(undefined);}
  function replace(account:Account,option:Provider,initial?:Agent) {
    open();edit({provider:option,account:account.external_agent?undefined:account,initial});
  }
  function pick(p:Provider) {
    open();
    if (p.kind!=='signin') {edit({provider:p});}
    else if (p.agents.length===1 && p.agents[0]) {signin({provider:p,agent:p.agents[0]});}
    else {choose(p);}
  }
  function signedIn(entry:SignIn) {
    signin(undefined);
    run(async()=>{
      await addAccount({provider:entry.provider.id,kind:'signin',agents:[entry.agent]});
      done(entry);
    });
  }
  const available=success?.provider.agents.filter(agent=>agent!==success.agent &&
    !data.accounts.some(a=>a.provider===success.provider.id && data.agents[agent].includes(a.id)))??[];
  const next=available[0];
  return <>
    {agents.flatMap(agent=>data.problems?.[agent] ? [<p key={agent} role="alert">{agentLabels[agent]}: {data.problems[agent]}</p>] : [])}
    {data.accounts.map(account=>{
      const option=providers.get(account.provider);
      const retry=signInAgain(data,account);
      const bad=account.state==='refused' || !!retry;
      const count=account.kind==='local' ? matches(catalog,{account,agents:usedBy(data,account.id)}).length : 0;
      return <div key={account.id} className="p54-r">
        <ProviderMark id={account.provider}/>
        <button type="button" style={{textAlign:'left'}} onClick={()=>open(account.id)}><b>{account.label}</b>
          <small className={bad?'bad':''}>{retry || summary(account,count)}</small></button>
        <div className="a">
          {!account.external_agent && (bad && account.kind==='key' && option ?
            <button type="button" className="btn sm" onClick={()=>replace(account,option)}>Replace key</button> :
            <button type="button" className="btn ghost sm" disabled={busy} onClick={()=>run(()=>checkAccount(account.id))}>Check</button>)}
          <button type="button" className="ib sm" aria-label={'More for '+account.label} onClick={()=>open(account.id)}>
            <Icon name="ellipsis"/></button>
        </div>
      </div>;
    })}
    <div style={{padding:'14px 0 0',borderTop:'1px solid var(--kb-line)'}} data-row="account-add">
      <button type="button" className="btn" onClick={()=>open('add')}><Icon name="plus"/>Add an account</button>
    </div>
    <h2 data-row="account-matrix">Who uses what</h2><p>A key works for every agent you tick. A sign-in is separate for each agent.</p>
    <div className="p54-m"><table><thead><tr><th>Account</th>
      {agents.map(agent=><th key={agent}><Brand name={agent}/>{agentLabels[agent]}</th>)}
    </tr></thead><tbody>{data.accounts.map(account=>{
      const option=providers.get(account.provider);
      return <tr key={account.id}>
        <td>{account.label}<small>{account.kind==='signin'?'sign-in':account.kind}{account.state==='refused'?' refused':''}</small></td>
        {agents.map(agent=><td key={agent}><Cell account={account} provider={option} agent={agent} busy={busy}
          on={data.agents[agent].includes(account.id)} toggle={()=>run(()=>toggleAccount(data,agent,account.id))}
          signin={()=>option && signin({provider:option,agent})}
          add={()=>option && replace(account,option,agent)}/></td>)}
      </tr>;
    })}</tbody></table></div>
    {target==='add' && <PickProvider providers={data.providers.filter(p=>p.agents.length>0)} choose={pick} onClose={close}/>}
    {current && <Detail account={current} provider={provider} data={data} catalog={catalog} models={models} busy={busy} close={close}
      replace={()=>provider && replace(current,provider)} check={()=>run(()=>checkAccount(current.id))}
      toggle={agent=>run(()=>toggleAccount(data,agent,current.id))}
      remove={()=>run(async()=>{await removeAccount(current.id);close();})}/>}
    {form && <AccountForm {...form} onClose={close}/>}
    {choice && <Dialog title={'Sign in to '+choice.label} onClose={close}>
      {choice.agents.map(agent=><button type="button" key={agent} className="mi" onClick={()=>{
        choose(undefined);signin({provider:choice,agent});
      }}><Brand name={agent}/><span className="t">Sign in for {agentLabels[agent]}</span></button>)}
    </Dialog>}
    {login && <AccountSignIn provider={login.provider.id} agent={login.agent} onClose={close} onSuccess={()=>signedIn(login)}/>}
    {success && <Dialog title={'Signed in to '+success.provider.label} hideTitle onClose={close}>
      <b style={{fontSize:15.5}}>Signed in to {success.provider.label}</b>
      <p style={{margin:'6px 0 14px',color:'var(--kb-muted-strong)',fontSize:14}}>
        {agentLabels[success.agent]} uses it now. {available.length>0 &&
          new Intl.ListFormat('en').format(available.map(agent=>agentLabels[agent]))+' can have a '+success.provider.label+' sign-in too, each asks once.'}
      </p>
      <div style={{display:'flex',gap:8}}>
        <button type="button" className="btn fill" onClick={close}>Done</button>
        {next && <button type="button" className="btn" onClick={()=>{done(undefined);signin({provider:success.provider,agent:next});}}>
          Sign in for {agentLabels[next]}</button>}
      </div>
    </Dialog>}
  </>;
}
