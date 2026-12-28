import { useDeferredValue, useEffect, useRef, useState } from 'react';
import { Brand, Dialog, Icon, invalidate, Popover, send, toast } from '../core';
import { AnimalLoader } from '../shared/AnimalLoader';
import type { KbModelChange } from '../types';
import { accountProvider } from '../composer/models';
import type { Account, Agent } from './accounts';
import { Failure, Switch, useJob } from './controls';
import { icon, names } from './providers';
import type { Provider, useModels } from './providers';

type Catalog = ReturnType<typeof useModels>;
type Model = Provider['models'][number];
export type Scope = {agent?:Agent;provider?:string;account?:Account;agents?:Array<Agent>};

export function modelsFor(catalog:Catalog,scope:Scope) {
  const {agent,account,agents}=scope;
  return catalog.providers.flatMap(provider=>{
    const models=provider.models.filter(m=>{
      if (agent && m.engine!==agent) {return false;}
      if (scope.provider) {return accountProvider(m.engine,m)===scope.provider;}
      if (!account) {return true;}
      if (!agents?.includes(m.engine)) {return false;}
      const id=accountProvider(m.engine,m);
      return id===account.provider || (m.engine!=='hermes' && id==='openai' && account.provider==='chatgpt');
    });
    if (!models.length) {return [];}
    const routes=new Map(models.map(m=>[m.engine,m.provider]));
    return [{...provider,models,routes,hidden:models.every(m=>!m.active)}];
  });
}

function Highlight({text,query}: {text:string; query:string}) {
  const start = query ? text.toLowerCase().indexOf(query) : -1;
  return start < 0 ? <>{text}</> : <>{text.slice(0,start)}<mark>{text.slice(start,start+query.length)}</mark>{text.slice(start+query.length)}</>;
}

async function changeModels(catalog: Catalog, changes: Array<KbModelChange>) {
  await send('PATCH','/kb/agents/prefs/models',{changes, catalog:catalog.catalog});
  invalidate('agents:prefs');
}

function ProviderRow({ provider, catalog, query = '' }: {
  provider: Provider; catalog: Catalog; query?: string;
}) {
  const [opened, setOpened] = useState(false);
  const [menu, setMenu] = useState<HTMLElement|null>(null);
  const [page, setPage] = useState({query, limit:40});
  const limit = page.query === query ? page.limit : 40;
  const more = useRef<HTMLDivElement>(null);
  const row = useRef<HTMLDivElement>(null);
  const { busy, run } = useJob();
  const {models, hidden, routes, name} = provider;
  const by = Array.from(routes.keys());
  const shown = models.filter(m => m.selected).length;
  const expanded = opened || !!query;
  const hits = query && !name.toLowerCase().includes(query) ? models.filter(m => matchModel(m,query)) : models;
  useEffect(() => {
    const target = more.current;
    if (!expanded || !target || hits.length <= limit) {return;}
    const observer = new IntersectionObserver(results => {
      if (results.some(r => r.isIntersecting)) { observer.disconnect(); setPage({query,limit:limit+40}); }
    }, {rootMargin:'280px'});
    observer.observe(target);
    return () => observer.disconnect();
  },[expanded,limit,hits.length,query]);
  function toggleProvider(value: boolean) {
    setMenu(null);
    const changes: Array<KbModelChange> = [];
    for (const [engine,id] of routes) {
      const wasEnabled = catalog.prefs.data?.providers[engine + '::' + id] !== false;
      if (value !== wasEnabled) {changes.push({kind:'provider',engine,provider:id,value});}
    }
    if (!changes.length) {return;}
    run(async () => {
      await changeModels(catalog,changes);
      toast(name + (value ? ' is back in the model picker' : ' is hidden from the model picker'), 'info', {
        label:'Undo', onClick:() => run(() => changeModels(catalog,changes.map(change => ({...change, value:!value})))),
      });
    });
  }
  const disabled = busy || catalog.prefs.loading || !catalog.prefs.data;
  return <>
    <div ref={row} className={'set-row s51-p' + (hidden ? ' is-hidden':'')} data-row={'pv-' + provider.id}>
      <button type="button" className="s51-p__l" aria-expanded={expanded} onClick={() => setOpened(!opened)}>
        <span className="s51-chev" aria-hidden="true"><Icon name="chevron-right"/></span>
        <Brand name={icon(provider.id)} className="pi--provider s51-p__i"/>
        {provider.custom && <i className="s51-cust" aria-hidden="true"><Icon name="terminal"/></i>}
        <span className="s51-p__t"><b><Highlight text={name} query={query}/></b>
          <small>{by.map(e => names[e]).join(' and ')}</small></span>
      </button>
      <div className="set-row__c">
        <span className="s51-n tnum" data-tip="In the picker">{shown}<span>/{models.length}</span></span>
        <Switch label={name + ' in the model picker'} value={!hidden} disabled={disabled} onChange={toggleProvider}/>
        <button type="button" className="ib sm" aria-label={'More for ' + name} onClick={e => setMenu(menu ? null : e.currentTarget)}><Icon name="ellipsis"/></button>
      </div>
    </div>
    {expanded && <div className="s51-ms">
      {hits.slice(0,limit).map(model => {
        const label = model.displayName || model.id;
        return <div key={model.engine + ':' + model.id} className="s51-m">
          <span className="s51-m__t"><Brand name={icon(label)} className="pi--model"/><b title={model.id}><Highlight text={label} query={query}/></b>
            {by.length > 1 ? <small>{names[model.engine]}</small> : model.isDefault && <small>Default</small>}</span>
          <Switch small label={label + ' in the picker'} value={model.selected} disabled={disabled} onChange={value =>
            run(() => changeModels(catalog,[{kind:'model',engine:model.engine,model:model.id,value}]))}/>
        </div>;
      })}
      {hits.length > limit && <div ref={more} className="s51-ms__more">{hits.length - limit} more in {name} — type a name above to find one</div>}
    </div>}
    {menu && <Popover anchor={menu} align="end" onClose={() => setMenu(null)}>
      <div role="menu" className="s51-menu">
        <button type="button" className="mi" role="menuitem" onClick={() => {
          setMenu(null); setOpened(true); row.current?.scrollIntoView({block:'center'});
        }}><Icon name="list"/><span className="t">Models…<small>{shown} of {models.length} in the picker</small></span></button>
        <button type="button" className="mi" role="menuitem" disabled={disabled} onClick={() => toggleProvider(hidden)}>
          <Icon name="eye"/><span className="t">{hidden ? 'Show in the picker':'Hide from the picker'}<small>{hidden ? 'Its models come back':'Stays connected'}</small></span>
        </button>
      </div>
    </Popover>}
  </>;
}

function matchModel(model:Model, q:string) {
  return model.displayName.toLowerCase().includes(q) || model.id.toLowerCase().includes(q);
}

export function AccountModels({catalog,scope,onClose,add}: {
  catalog:Catalog;scope:Scope;onClose:()=>void;add:()=>void;
}) {
  const [input,setInput]=useState('');
  const query=useDeferredValue(input.trim().toLowerCase());
  const [showHidden,setShowHidden]=useState(false);
  const search=useRef<HTMLInputElement>(null);
  useEffect(()=>{
    function focus(event:KeyboardEvent) {
      if (event.key==='/' && !event.ctrlKey && !event.metaKey && event.target!==search.current) {
        event.preventDefault();search.current?.focus();
      }
    }
    document.addEventListener('keydown',focus);
    return ()=>document.removeEventListener('keydown',focus);
  },[]);
  const providers=modelsFor(catalog,scope);
  const visible=providers.filter(p=>!p.hidden);
  const hidden=providers.filter(p=>p.hidden);
  const hits = query ? providers.filter(p => p.name.toLowerCase().includes(query) || p.models.some(m => matchModel(m,query))) : [];
  const count = hits.reduce((n,p) => n + (p.name.toLowerCase().includes(query) ? p.models.length : p.models.filter(m => matchModel(m,query)).length),0);
  const render = (p:Provider) => <ProviderRow key={p.id} catalog={catalog} provider={p} query={query}/>;
  return <Dialog title="Models" className="wide" onClose={onClose}>
    <section className="set-g s51-pv">
      <label className="s51-q" data-row="pv-find"><Icon name="search"/>
        <input id="s51-q" type="search" placeholder="Find a model or a provider" aria-label="Find a model or a provider"
          autoComplete="off" spellCheck={false} ref={search} value={input} onChange={e => setInput(e.target.value)}/><kbd>/</kbd></label>
      {catalog.failures.map((entry,i) => <Failure key={i} {...entry}/>)}
      <div id="s51-pvs">
        {catalog.loading && !(query ? hits : providers).length ? <AnimalLoader size="panel" label="Checking agents…"/> :
          query ? hits.length ? <>
          <p className="s51-found">{count} model{count === 1 ? '':'s'} in {hits.length} provider{hits.length === 1 ? '':'s'}
            {hits.some(p => p.hidden) && ' · hidden providers included'}</p>
          <div className="set-list s51-list">{hits.map(render)}</div></> :
          <p className="s51-found">No model or provider matches «{query}». <button type="button" className="s51-link"
            onClick={add}>Add an account</button></p> : <>
          <div className="set-list s51-list">{visible.map(render)}</div>
          {!!hidden.length && <><button type="button" className="s51-fold" aria-expanded={showHidden} data-row="pv-hide" onClick={() => setShowHidden(!showHidden)}>
            <span className="s51-chev" aria-hidden="true"><Icon name="chevron-right"/></span>Hidden · {hidden.length}
            <small>Connected, but not in the model picker</small><span className="s51-stack">{hidden.slice(0,6).map(p =>
              <Brand key={p.id} name={icon(p.id)} className="pi--provider"/>)}</span></button>
            {showHidden && <div className="set-list s51-list s51-list--hid">{hidden.map(render)}</div>}</>}
          {!providers.length && <p className="s51-found">Connect an agent to see its models. <button type="button" className="s51-link" onClick={add}>Add an account</button></p>}
        </>}
      </div>
    </section>
    <div className="dialog__foot"><button type="button" className="btn" onClick={onClose}>Done</button></div>
  </Dialog>;
}
