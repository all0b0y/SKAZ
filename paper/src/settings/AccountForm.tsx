import { useRef, useState } from 'react';
import { Brand, Dialog, Icon, RequestError } from '../core';
import { addAccount, agentLabels, agents, editAccount } from './accounts';
import type { Account, Agent, Provider } from './accounts';
import { icon } from './providers';

type Close = {onClose:()=>void};
const aliases = new Map([
  ['chatgpt','openai'], ['nebius-token-factory','nebius'], ['ai-gateway','vercel'], ['xiaomi','mimo'],
  ['kilocode','kilo'], ['tencent-tokenhub','hunyuan'], ['opencode-go','opencode'],
]);
export function ProviderMark({id}:{id:string}) {
  return <Brand name={icon(aliases.get(id) ?? id)} className="pi--provider"/>;
}

export function PickProvider({providers,choose,onClose}:Close & {
  providers:Array<Provider>;choose:(provider:Provider)=>void;
}) {
  const [query,setQuery]=useState('');
  const [all,expand]=useState(false);
  const search=query.trim().toLowerCase();
  const matches=providers.filter(p=>(p.label+' '+p.id).toLowerCase().includes(search));
  const entries=all || search ? matches : matches.slice(0,8);
  return <Dialog title="Add an account" hideTitle onClose={onClose}>
    <label className="field line"><Icon name="search"/>
      <input type="search" placeholder="Find a provider" aria-label="Find a provider" value={query}
        onChange={e=>setQuery(e.target.value)}/></label>
    <div className="p54-pick" style={{gridTemplateColumns:'1fr 1fr'}}>
      {entries.map(p=><button type="button" key={p.id} onClick={()=>choose(p)}><ProviderMark id={p.id}/>{p.label}</button>)}
    </div>
    {!entries.length && <p>No providers found.</p>}
    {entries.length<matches.length && <button type="button" className="b54-more" style={{marginTop:12}}
      onClick={()=>expand(true)}>All {providers.length} providers</button>}
  </Dialog>;
}

export function Who({provider,selected,onToggle,busy}:{
  provider:Provider;selected:Array<Agent>;onToggle:(agent:Agent)=>void;busy?:boolean;
}) {
  return <div className="p54-who" role="group" aria-label="Agents that use this account">
    {agents.map(agent=>{
      const allowed=provider.agents.includes(agent);
      return <button type="button" key={agent} aria-pressed={selected.includes(agent)} disabled={busy || !allowed}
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

export function AccountForm({provider,account,onClose,initial}:Close & {
  provider:Provider;account?:Account;initial?:Agent;
}) {
  const secret=useRef<HTMLInputElement>(null);
  const [selected,setSelected]=useState<Array<Agent>>(initial?[initial]:provider.agents);
  const [error,setError]=useState('');
  const [busy,wait]=useState(false);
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
      if (account) {await editAccount(account.id,changes);}
      else {await addAccount({...changes,provider:provider.id,kind:provider.kind,agents:selected});}
      if (secret.current) {secret.current.value='';}
      onClose();
    } catch (error_) {setError(errorText(provider,error_,value));}
    finally {wait(false);}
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
      {key && <p className="hint" style={{margin:'-8px 0 0'}}>Kept on this computer. SKAZ gives it only to the agents you tick.</p>}
      <label><span>Name it</span><span className="field line">
        <input name="label" defaultValue={account?.label ?? provider.label} aria-label="Name" required maxLength={120} disabled={busy}/>
      </span></label>
      {!account && <div><span style={{display:'block',marginBottom:7,fontSize:13,fontWeight:600}}>Let these agents use it</span>
        <Who provider={provider} selected={selected} busy={busy} onToggle={agent=>setSelected(current=>
          current.includes(agent)?current.filter(a=>a!==agent):[...current,agent])}/>
        {blocked.map(agent=><p className="hint" key={agent}>{agentLabels[agent]} can’t use {provider.label}.</p>)}
      </div>}
      <div style={{display:'flex',gap:8}}><button type="submit" className="btn fill" disabled={busy}>Check and save</button>
        <button type="button" className="btn ghost" disabled={busy} onClick={onClose}>Cancel</button></div>
    </form>
  </Dialog>;
}
