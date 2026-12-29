import { useState } from 'react';
import { Brand, Dialog, go, Icon } from '../core';
import { AccountForm, PickProvider, ProviderMark, Subscriptions, Who } from './AccountForm';
import { modelsFor } from './AccountModels';
import type { Scope } from './AccountModels';
import { Selection, SignInResult } from './AccountSelection';
import { AccountSignIn, AgentSetup } from './AgentSetup';
import {
  accountState, activeAccount, addAccount, agentLabels, agents, checkAccount, detachSignIn, directUses, impact,
  isDirect, mustSwitchFirst, removeAccount, routeProblem, selectAccount, selectDirect, signInAgain, signOut,
  source, stopDirect, toggleAccount, usedBy,
} from './accounts';
import type { Account, AccountList, Agent, Provider } from './accounts';
import { useJob } from './controls';
import { statusOf } from './providers';
import type { useModels } from './providers';

type Catalog=ReturnType<typeof useModels>;
type SignIn={provider:Provider;agent:Agent};
type Props={
  data:AccountList;catalog:Catalog;target?:string;requested?:Agent;open:(id?:string)=>void;models:(scope:Scope)=>void;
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
  if (account.external_agent) {
    const n=account.external_count;
    return 'Added in '+agentLabels[account.external_agent]+(n ? ' · '+n+(n===1?' connection':' connections') : '');
  }
  if (account.provider==='openalex') {return 'Managed in Scientific catalogues';}
  if (account.state==='refused') {
    return account.kind==='key'?'The key was refused. Check or replace it before use.':
      account.kind==='signin'?'Sign in again.':'Could not connect to this address.';
  }
  if (account.kind==='signin') {return account.state==='ok'?'Browser sign-in verified':'Sign-in not verified';}
  if (account.kind==='local') {return 'On this computer · '+count+(count===1?' model':' models');}
  const date=checkedAt(account);
  const state=account.state==='ok'?'works'+(date?', checked '+date:''):'not verified';
  return (account.key_last4?'Key ends in '+account.key_last4:'API key')+' · '+state;
}

function manageScience() {go('settings',{tab:'search',row:'openalex-key'});}

const list=(names:Array<string>)=>new Intl.ListFormat('en').format(names);

function unavailable(data:AccountList,account:Account,unset:Array<Agent>) {
  if (isDirect(data,account) && data.direct?.[account.provider]!==account.id) {return 'Unavailable for '+directUses.get(account.provider);}
  const pending=usedBy(data,account.id).filter(agent=>!unset.includes(agent) && activeAccount(data,agent,account.provider)?.id===account.id &&
    routeProblem(data,agent,account.provider));
  return pending.length ? 'Not applied in '+list(pending.map(agent=>agentLabels[agent])) : '';
}

function Detail({account,data,catalog,provider,models,close,replace,check,toggle,remove,busy,problem,choose,logout,detach}:{
  account:Account;data:AccountList;catalog:Catalog;provider?:Provider;models:Props['models'];
  close:()=>void;replace:()=>void;check:()=>void;toggle:(agent:Agent)=>void;remove:()=>void;busy:boolean;problem?:string;
  choose:(agent:Agent)=>void;logout:(agent:Agent)=>void;detach:(agent:Agent)=>void;
}) {
  const users=usedBy(data,account.id);
  const locked=users.filter(agent=>mustSwitchFirst(data,agent,account));
  const scope={account,agents:users.filter(agent=>activeAccount(data,agent,account.provider)?.id===account.id &&
    !routeProblem(data,agent,account.provider) && accountState(account,agent)==='ok')};
  const available=modelsFor(catalog,scope).flatMap(p=>p.models);
  const external=account.external_agent;
  const signin=account.kind==='signin';
  return <Dialog title={account.label} hideTitle onClose={()=>{if (!busy) {close();}}}>
    <div className="p54-actions">
      <ProviderMark id={account.provider}/>
      <b style={{flex:1,overflowWrap:'anywhere'}}>{account.label}</b>
      <button type="button" className="ib sm" aria-label="Close" disabled={busy} onClick={close}><Icon name="x"/></button>
    </div>
    {problem && <p role="alert">{problem}</p>}
    {external ? <>
      <p className="p54-note">{account.external_count===1 ? 'This connection was' : (account.external_count || 'These')+' connections were'} added in {agentLabels[external]}, in SKAZ’s folder for it. Your own {agentLabels[external]} keeps its accounts.</p>
      <button type="button" className="btn danger sm" disabled={busy} onClick={remove}>Remove from {agentLabels[external]}</button>
    </>
      : account.provider==='openalex' ? <button type="button" className="btn line sm" onClick={manageScience}>Manage OpenAlex</button>
      : <>
        <dl className="b54-gl" style={{margin:'14px 0 18px'}}>
          <dt>{account.kind==='key'?'Key':signin?'Sign-in':'Address'}</dt>
          <dd>{account.base_url || source(account)}
            {!signin && provider && <button type="button" className="b54-more" style={{margin:'0 0 0 8px'}}
              disabled={busy} onClick={replace}>Replace</button>}
          </dd>
          <dt>Last check</dt><dd>{checkedAt(account,true)}
            <button type="button" className="b54-more" style={{margin:'0 0 0 8px'}} disabled={busy} onClick={check}>Check now</button>
          </dd>
          <dt>Models</dt><dd>{available.length} available, {available.filter(m=>m.visible).length} shown
            {available.length>0 && <button type="button" className="b54-more" style={{margin:'0 0 0 8px'}}
              disabled={busy} onClick={()=>{close();models(scope);}}>Choose</button>}
          </dd>
        </dl>
        {account.state==='refused' && <p role="alert">{summary(account,available.length)}</p>}
        <b>{signin?'Signed in separately':'Assigned to'}</b>
        {signin && <p className="p54-note">Stop using a sign-in to disconnect it in SKAZ. Signing out also ends the session in that agent’s SKAZ profile.</p>}
        {provider && !signin && <Who provider={provider} selected={users} onToggle={toggle} busy={busy} locked={locked}/>}
        {users.map(agent=><div key={agent}>
          <Selection account={account} agent={agent} data={data} busy={busy} choose={()=>choose(agent)}/>
          {signin && <div className="p54-actions">
            <button type="button" className="btn line sm" disabled={busy || locked.includes(agent)}
              onClick={()=>detach(agent)}>Stop using in {agentLabels[agent]}</button>
            <button type="button" className="btn danger sm" disabled={busy || locked.includes(agent)}
              onClick={()=>logout(agent)}>Sign out of {agentLabels[agent]}</button>
          </div>}
        </div>)}
        {locked.length>0 && <p className="p54-note">Before disconnecting, select another account for this provider or unassign the other one in {list(locked.map(a=>agentLabels[a]))}.</p>}
        <p className="p54-note">{impact(data,account)}</p>
        <button type="button" className="btn danger sm" disabled={busy || !!locked.length} onClick={remove}>Remove account</button>
      </>}
  </Dialog>;
}

function Cell({account,agent,provider,data,busy,toggle,signin,choose}:{
  account:Account;agent:Agent;provider?:Provider;data:AccountList;busy:boolean;
  toggle:()=>void;signin:()=>void;choose:()=>void;
}) {
  const name=agentLabels[agent];
  const label=account.label+' in '+name;
  if (account.external_agent) {return account.external_agent===agent ? 'External' : '—';}
  if (!provider?.agents.includes(agent)) {return '—';}
  const on=data.agents[agent].includes(account.id);
  const browser=account.kind==='signin';
  const state=accountState(account,agent);
  const selected=activeAccount(data,agent,account.provider)?.id===account.id;
  const problem=selected && routeProblem(data,agent,account.provider);
  return <div className="p54-cell">
    {browser ? on && state==='ok' ?
      <span className="p54-ck" role="img" aria-label={label} data-used=""><Icon name="check"/></span> :
      <button type="button" className="btn ghost sm" disabled={busy} aria-label={'Sign in to '+account.label+' for '+name}
        onClick={signin}>Sign in</button> :
      <button type="button" className="p54-ck" role="checkbox" aria-checked={on} aria-label={label}
        disabled={busy || mustSwitchFirst(data,agent,account)} onClick={toggle}><Icon name="check"/></button>}
    {on && (state!=='ok' ?
      <small>{selected?'Requested · ':''}{state==='unchecked'?'Not verified':'Refused'}</small> :
      problem ? <small>Not applied</small> :
      selected ? <small>Selected</small> :
      <button type="button" className="btn line sm" disabled={busy} onClick={choose}
        aria-label={'Use '+account.label+' for '+name}>Select</button>)}
  </div>;
}

function Direct({account,data,busy,choose,stop}:{account:Account;data:AccountList;busy:boolean;choose:()=>void;stop:()=>void}) {
  const usage=directUses.get(account.provider);
  if (!usage || account.kind!=='key' || account.external_agent) {return '—';}
  const selected=isDirect(data,account);
  const available=data.direct?.[account.provider]===account.id && account.state!=='refused';
  const status=!available ? 'Selected · unavailable' : account.state==='unchecked' ? 'Selected · not verified' : 'Selected';
  if (account.provider==='openalex') {
    return <div className="p54-cell"><small>{usage}</small>{selected && <small>{status}</small>}</div>;
  }
  return <div className="p54-cell">
    <small>{usage}</small>
    {selected ? <>
      <small>{status}</small>
      <button type="button" className="btn ghost sm" disabled={busy} onClick={stop}
        aria-label={'Stop using '+account.label+' for '+usage}>Disconnect</button>
    </> :
      account.state==='ok' ? <button type="button" className="btn line sm" disabled={busy} onClick={choose}
        aria-label={'Use '+account.label+' for '+usage}>Select</button> : <small>Unavailable</small>}
  </div>;
}

export function Accounts({data,catalog,target,requested,open,models}:Props) {
  const {busy,run}=useJob();
  const [form,edit]=useState<{provider:Provider;account?:Account;initial?:Agent}>();
  const [login,signin]=useState<SignIn>();
  const signInStatus=login && statusOf(catalog.statuses.data,login.agent);
  const prepare=signInStatus && (!signInStatus.enabled || signInStatus.canInstall || signInStatus.health==='needs_restart');
  const [success,done]=useState<SignIn & {snapshot:AccountList}>();
  const [choice,choose]=useState<Provider>();
  const [setup,prepareAgent]=useState<Agent>();
  const [problem,fail]=useState<string>();
  // One question about the agent itself, instead of the same reason under each of its accounts.
  const unset=agents.filter(agent=>{
    const status=statusOf(catalog.statuses.data,agent);
    return status && data.agents[agent].some(id=>data.accounts.some(row=>row.id===id && !row.external_agent)) &&
      (!status.enabled || status.canInstall || status.installedCli==='blocked');
  });
  const providers=new Map(data.providers.map(p=>[p.id,p]));
  const available=requested ? data.providers.filter(p=>p.agents.includes(requested)) : data.providers;
  const current=data.accounts.find(a=>a.id===target);
  const provider=current && providers.get(current.provider);
  function close() {
    open();edit(undefined);choose(undefined);signin(undefined);done(undefined);prepareAgent(undefined);fail(undefined);
  }
  function remove(id:string) {
    fail(undefined);
    run(async()=>{
      try {await removeAccount(id);}
      catch (error) {
        fail(error instanceof Error ? error.message : 'Couldn’t remove this account. Try again.');
        return;
      }
      close();
    });
  }
  function pick(p:Provider) {
    open();
    if (p.kind!=='signin') {edit({provider:p,initial:requested});}
    else if (requested) {signin({provider:p,agent:requested});}
    else if (p.agents.length===1 && p.agents[0]) {signin({provider:p,agent:p.agents[0]});}
    else {choose(p);}
  }
  function signedIn(entry:SignIn) {
    signin(undefined);
    run(async()=>{
      const snapshot=await addAccount({provider:entry.provider.id,kind:'signin',agents:[entry.agent]});
      done({...entry,snapshot});
    });
  }
  return <>
    <Subscriptions providers={available} choose={pick} busy={busy}/>
    {unset.length>0 && <div role="status" className="p54-note">
      <p>Set up {list(unset.map(agent=>agentLabels[agent]))} to use the accounts you added. Your sign-ins and keys are kept.</p>
      <div className="p54-actions">{unset.map(agent=><button type="button" key={agent} className="btn line sm"
        onClick={()=>prepareAgent(agent)}>Set up {agentLabels[agent]}</button>)}</div>
    </div>}
    {data.accounts.map(account=>{
      const option=providers.get(account.provider);
      const retry=signInAgain(data,account);
      const warning=account.state==='ok' ? unavailable(data,account,unset) : '';
      const expired=account.kind==='signin' ? usedBy(data,account.id).find(agent=>accountState(account,agent)==='refused') : undefined;
      const bad=account.state==='refused' || !!retry;
      const count=account.kind==='local' ? modelsFor(catalog,{account,agents:usedBy(data,account.id)}).flatMap(p=>p.models).length : 0;
      const science=account.provider==='openalex';
      return <div key={account.id} className="p54-r">
        <ProviderMark id={account.provider}/>
        <button type="button" style={{textAlign:'left'}} onClick={()=>science?manageScience():open(account.id)}><b>{account.label}</b>
          <small className={bad || warning?'bad':''}>{retry || warning || summary(account,count)}</small></button>
        <div className="a">
          {science ? <button type="button" className="btn line sm" onClick={manageScience}>Manage OpenAlex</button> :
            <>
              {!account.external_agent && (bad && account.kind==='key' && option ?
                <button type="button" className="btn sm" disabled={busy} onClick={()=>edit({account,provider:option})}>Replace key</button> :
                expired && option ?
                <button type="button" className="btn sm" disabled={busy} onClick={()=>signin({provider:option,agent:expired})}
                  aria-label={'Sign in to '+account.label+' again for '+agentLabels[expired]}>Sign in</button> :
                <button type="button" className="btn ghost sm" disabled={busy} onClick={()=>run(()=>checkAccount(account.id))}>Check</button>)}
              <button type="button" className="ib sm" aria-label={'More for '+account.label} onClick={()=>open(account.id)}>
                <Icon name="ellipsis"/></button>
            </>}
        </div>
      </div>;
    })}
    <div style={{padding:'14px 0 0',borderTop:'1px solid var(--kb-line)'}} data-row="account-add">
      <button type="button" className="btn" disabled={busy} onClick={()=>open('add')}>Add an account</button>
    </div>
    <h2 data-row="account-matrix">Who uses what</h2>
    <p>Tick to assign a connection. Select one per provider for new requests. API keys may incur charges. Direct SKAZ features have their own selection.</p>
    <div className="p54-m"><table><thead><tr><th>Account</th>
      {agents.map(agent=><th key={agent}><Brand name={agent}/>{agentLabels[agent]}</th>)}<th>SKAZ directly</th>
    </tr></thead><tbody>{data.accounts.map(account=>{
      const option=providers.get(account.provider);
      return <tr key={account.id}>
        <td>{account.label}<small>{account.kind==='signin'?'Browser sign-in':account.kind==='key'?'API key':'Local'}{account.key_last4?' · '+account.key_last4:''}</small></td>
        {agents.map(agent=><td key={agent}><Cell account={account} provider={option} agent={agent} data={data} busy={busy}
          toggle={()=>run(()=>toggleAccount(data,agent,account.id))}
          signin={()=>option && signin({provider:option,agent})}
          choose={()=>run(()=>selectAccount(data,agent,account))}/></td>)}
        <td><Direct account={account} data={data} busy={busy} choose={()=>run(()=>selectDirect(account.id))}
          stop={()=>run(()=>stopDirect(account.id))}/></td>
      </tr>;
    })}</tbody></table></div>
    {target==='add' && <PickProvider providers={available} choose={pick} onClose={close}/>}
    {current && <Detail account={current} problem={problem} provider={provider} data={data} catalog={catalog} models={models} busy={busy} close={close}
      replace={()=>{if (provider) {open();edit({account:current,provider});}}} check={()=>run(()=>checkAccount(current.id))}
      toggle={agent=>run(()=>toggleAccount(data,agent,current.id))}
      choose={agent=>run(()=>selectAccount(data,agent,current))}
      logout={agent=>run(async()=>{await signOut(agent,current.id);close();})}
      detach={agent=>run(async()=>{await detachSignIn(agent,current.id);close();})}
      remove={()=>remove(current.id)}/>}
    {form && <AccountForm {...form} data={data} onClose={close}/>}
    {choice && <Dialog title={'Sign in to '+choice.label} onClose={close}>
      <p className="p54-note">Choose one agent for this subscription. Other agents keep their own sign-ins.</p>
      {choice.agents.map(agent=><button type="button" key={agent} className="mi" onClick={()=>{
        choose(undefined);signin({provider:choice,agent});
      }}><Brand name={agent}/><span className="t">Sign in for {agentLabels[agent]}</span></button>)}
    </Dialog>}
    {setup && <Dialog title={'Set up '+agentLabels[setup]} onClose={close} hideTitle>
      <AgentSetup engine={setup}/>
      <button type="button" className="btn ghost sm" onClick={close}>Close</button>
    </Dialog>}
    {login && (prepare ? <Dialog title={'Set up '+agentLabels[login.agent]} onClose={close} hideTitle>
      <AgentSetup engine={login.agent}/>
      <button type="button" className="btn ghost sm" onClick={close}>Close</button>
    </Dialog> : <AccountSignIn provider={login.provider.id} agent={login.agent} onClose={close} onSuccess={()=>signedIn(login)}/>)}
    {success && <SignInResult snapshot={success.snapshot} provider={success.provider.id} label={success.provider.label}
      agent={success.agent} close={close}/>}
  </>;
}
