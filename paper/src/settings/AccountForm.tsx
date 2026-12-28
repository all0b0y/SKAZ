import { useRef, useState } from 'react';
import { Brand, Dialog, Icon, RequestError } from '../core';
import { activeAccount, addAccount, agentLabels, agents, directUses, editAccount, routeProblem } from './accounts';
import type { Account, AccountList, Agent, Provider } from './accounts';
import { AccountResult } from './AccountSelection';
import { icon } from './providers';

type Close = {onClose:()=>void};
const aliases = new Map([
  ['chatgpt','openai'], ['nebius-token-factory','nebius'], ['ai-gateway','vercel'], ['xiaomi','mimo'],
  ['kilocode','kilo'], ['tencent-tokenhub','hunyuan'], ['opencode-go','opencode'],
]);
export function ProviderMark({id}:{id:string}) {
  return <Brand name={icon(aliases.get(id) ?? id)} className="pi--provider"/>;
}

type ProviderChoices = {providers:Array<Provider>;choose:(provider:Provider)=>void;busy?:boolean};

function ProviderGroup({title,hint,providers,choose,busy}:ProviderChoices & {title:string;hint?:string}) {
  if (!providers.length) {return null;}
  return <section className="p54-options" aria-label={title}>
    <h3>{title}</h3>
    {hint && <p>{hint}</p>}
    <div className="p54-pick">
      {providers.map(p=><button type="button" key={p.id} disabled={busy} onClick={()=>choose(p)}>
        <ProviderMark id={p.id}/>{p.label}
      </button>)}
    </div>
  </section>;
}

export function Subscriptions({providers,choose,busy}:ProviderChoices) {
  return <ProviderGroup title="Subscriptions" hint="Sign in without an API key."
    providers={providers.filter(p=>p.kind==='signin' && p.agents.length>0)} choose={choose} busy={busy}/>;
}

export function PickProvider({providers,choose,onClose}:Close & Omit<ProviderChoices,'busy'>) {
  const [query,setQuery]=useState('');
  const [all,expand]=useState(false);
  const search=query.trim().toLowerCase();
  const matches=providers.filter(p=>{
    const terms=p.id==='chatgpt' ? ' OpenAI Codex' : '';
    return p.agents.length>0 && (p.label+' '+p.id+terms).toLowerCase().includes(search);
  });
  const keys=matches.filter(p=>p.kind==='key');
  const entries=all || search ? keys : keys.slice(0,8);
  return <Dialog title="Add an account" hideTitle onClose={onClose}>
    <label className="field line"><Icon name="search"/>
      <input type="search" placeholder="Find a provider" aria-label="Find a provider" value={query}
        onChange={e=>setQuery(e.target.value)}/></label>
    <Subscriptions providers={matches} choose={choose}/>
    <ProviderGroup title="API keys" providers={entries} choose={choose}/>
    {entries.length<keys.length && <button type="button" className="b54-more"
      onClick={()=>expand(true)}>All {keys.length} API key providers</button>}
    <ProviderGroup title="Local models" providers={matches.filter(p=>p.kind==='local')} choose={choose}/>
    {!matches.length && <p>No providers found.</p>}
  </Dialog>;
}

export function Who({provider,selected,onToggle,busy,locked=[]}:{
  provider:Provider;selected:Array<Agent>;onToggle:(agent:Agent)=>void;busy?:boolean;locked?:Array<Agent>;
}) {
  return <div className="p54-who" role="group" aria-label="Agents that use this account">
    {agents.map(agent=>{
      const allowed=provider.agents.includes(agent);
      return <button type="button" key={agent} aria-pressed={selected.includes(agent)} disabled={busy || !allowed || locked.includes(agent)}
        style={allowed?undefined:{opacity:.5}} onClick={()=>onToggle(agent)}><Brand name={agent}/>{agentLabels[agent]}</button>;
    })}
  </div>;
}

function errorText(provider:Provider,error:unknown,value:string) {
  if (error instanceof RequestError && !error.message.includes(value)) {
    if (error.status===422 && provider.kind==='key' && error.message.includes('refused this key')) {
      return provider.label+' refused this key. Copy it again from your account page.';
    }
    // The account API translates delivery failures into safe descriptions
    // (for example when a local agent could not remove its copy).
    if (error.status===503) {return error.message;}
    if (error.status===422 && provider.kind==='local') {return 'Check the address and try again.';}
  }
  return 'Could not save this account. Check the connection and agent settings, then try again.';
}

export function AccountForm({provider,account,onClose,initial,data}:Close & {
  provider:Provider;account?:Account;initial?:Agent;data:AccountList;
}) {
  const secret=useRef<HTMLInputElement>(null);
  const [selected,setSelected]=useState<Array<Agent>>(initial && provider.agents.includes(initial)?[initial]:[]);
  const [direct,setDirect]=useState(false);
  const usage=directUses.get(provider.id);
  const [error,setError]=useState('');
  const [busy,wait]=useState(false);
  const [saved,show]=useState<{snapshot:AccountList;row:Account}>();
  const key=provider.kind==='key';
  const blocked=agents.filter(a=>!provider.agents.includes(a));
  const address=account?.base_url || (provider.id==='ollama'?'http://localhost:11434':'http://localhost:1234/v1');
  async function save(form:HTMLFormElement) {
    if (busy || !secret.current) {return;}
    const value=secret.current.value.trim();
    const label=String(new FormData(form).get('label')??'').trim();
    if (!value || !label) {setError('Fill in both fields.');return;}
    const changes=key ? {label,key:value} : {label,base_url:value};
    wait(true); setError('');
    try {
      const snapshot=account ? await editAccount(account.id,changes) :
        await addAccount({...changes,provider:provider.id,kind:provider.kind,agents:selected,...(usage && {direct})});
      if (secret.current) {secret.current.value='';}
      if (!account && selected.length) {
        const created=snapshot.accounts.filter(item=>item.provider===provider.id && !item.external_agent &&
          !data.accounts.some(old=>old.id===item.id));
        const row=created[0];
        if (created.length===1 && row && selected.some(agent=>activeAccount(snapshot,agent,row.provider)?.id!==row.id ||
          routeProblem(snapshot,agent,row.provider))) {
          show({snapshot,row});
          return;
        }
      }
      onClose();
    } catch (error_) {
      if (key && secret.current) {secret.current.value='';}
      setError(errorText(provider,error_,value));
    }
    finally {wait(false);}
  }
  if (saved) {
    return <AccountResult title={'Saved '+saved.row.label} snapshot={saved.snapshot} id={saved.row.id}
      agents={selected} close={onClose}/>;
  }
  return <Dialog title={provider.label} hideTitle onClose={()=>{if (!busy) {onClose();}}}>
    <b style={{fontSize:15.5}}>{provider.label}</b>
    <form className="p54-f" autoComplete="off" onSubmit={e=>{e.preventDefault();void save(e.currentTarget);}}>
      <label><span>{key?'Key':'Address'}</span><span className="field line">
        <input ref={secret} type={key?'password':'url'} aria-label={key?'Key':'Address'} required disabled={busy}
          autoComplete="off" spellCheck={false} autoCapitalize="off" aria-invalid={!!error} maxLength={key?4096:500}
          placeholder={provider.id==='openrouter'?'sk-or-…':undefined} defaultValue={key?undefined:address}/>
      </span></label>
      {error && <p role="alert" className="err" style={{margin:'-8px 0 0'}}>{error}</p>}
      {key && <p className="hint" style={{margin:'-8px 0 0'}}>Encrypted in your SKAZ profile. Selected agents keep their own working copies. API usage may incur charges.</p>}
      <label><span>Name it</span><span className="field line">
        <input name="label" defaultValue={account?.label ?? provider.label} aria-label="Name" required maxLength={120} disabled={busy}/>
      </span></label>
      {!account && <div><span style={{display:'block',marginBottom:7,fontSize:13,fontWeight:600}}>Let these agents use it</span>
        <Who provider={provider} selected={selected} busy={busy} onToggle={agent=>setSelected(current=>
          current.includes(agent)?current.filter(a=>a!==agent):[...current,agent])}/>
        {blocked.map(agent=><p className="hint" key={agent}>{agentLabels[agent]} can’t use {provider.label}.</p>)}
      </div>}
      {!account && usage && <button type="button" className="p54-actions" role="checkbox"
        aria-checked={direct} disabled={busy} onClick={()=>setDirect(!direct)}>
        <span className="p54-ck" data-used={direct?'':undefined}><Icon name="check"/></span>
        Select this key for {usage} in SKAZ
      </button>}
      <div style={{display:'flex',gap:8}}><button type="submit" className="btn fill" disabled={busy}>Check and save</button>
        <button type="button" className="btn ghost" disabled={busy} onClick={onClose}>Cancel</button></div>
    </form>
  </Dialog>;
}
