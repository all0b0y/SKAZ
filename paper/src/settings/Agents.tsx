import { Fragment, useDeferredValue, useEffect, useRef, useState } from 'react';
import { Brand, Dialog, get, Icon, invalidate, Popover, send, toast, useData, useRoute } from '../core';
import type { KbAgentUpdates, KbModelChange } from '../types';
import { AROW, AVAIL } from './paperObjects';
import { agentHint, updateHint } from './catalog';
import { isEngine } from '../composer/models';
import { actionLabels, AgentSetup, taskFor } from './AgentSetup';
import { elementTarget, Failure, Row, State, Switch, useJob } from './controls';
import { allAgents, icon, marks, methods, names, statusLabel, statusOf, unsupported, useModels } from './providers';
import type { Engine, Provider } from './providers';

type Catalog = ReturnType<typeof useModels>;
type Model = Provider['models'][number];

function AgentRows({catalog,initial}: {catalog: Catalog;initial?: string}) {
  const updates = useData('settings:updates', () => get<KbAgentUpdates>('/kb/agents/updates'));
  const [expanded, setExpanded] = useState<string|undefined>(initial);
  const { busy, run } = useJob();
  return <section className="set-g"><h3 className="set-grp">Agents</h3><div className="set-list">
    {allAgents.map(agent => {
      const status = statusOf(catalog.statuses.data,agent);
      const routes = catalog.providers.filter(provider => isEngine(agent) && provider.routes.has(agent));
      const visible = routes.filter(provider => !provider.hidden);
      const hidden = routes.length - visible.length;
      const task = taskFor(status);
      return <Fragment key={agent}>
        <div className="set-row s51-a" data-row={AROW[agent]}>
          <div className="set-row__l"><b><span className="s51-a__m"><Brand name={marks[agent]}/></span>{names[agent]}</b>
            <small><span className="s51-stack">{visible.slice(0,4).map(v => <Brand key={v.id} name={icon(v.id)} className="pi--provider"/>)}</span>
              {visible.slice(0,3).map(v => v.name).join(', ')}{visible.length > 3 && ' +' + (visible.length - 3)}
              {hidden > 0 && (visible.length ? ' · ' : '') + hidden + ' hidden'}
              {!routes.length && (agent === 'claude_code' ? unsupported : methods[agent])}</small>
          </div>
          <div className="set-row__c"><span className="set-v tnum a50-ver">{status?.version}</span>
            <State tone={status?.health === 'ready' && status.enabled ? 'ok':undefined}>
              {catalog.statuses.loading && !status && agent !== 'claude_code' ? 'Checking…' : statusLabel(status)}
            </State>
            <button type="button" className={'btn sm ' + (task === 'manage' ? 'ghost' : task === 'update' ? 'fill':'line')}
              aria-expanded={expanded === agent} disabled={!status} onClick={() => setExpanded(expanded === agent ? undefined : agent)}>
              {actionLabels[task]}</button>
          </div>
        </div>
        {expanded === agent && isEngine(agent) && <div className="a50-in"><AgentSetup engine={agent}/></div>}
      </Fragment>;
    })}
    <Row id="agent-updates" label="Check for agent updates automatically" hint={updateHint}>
      <Switch label="Check for agent updates" value={updates.data?.auto} disabled={busy || updates.loading}
        onChange={auto => run(async () => { await send('PUT','/kb/agents/updates/settings',{auto}); updates.reload(); })}/>
    </Row>
    <Failure {...updates}/>
    <Row id="agent-add" label="Add an agent" hint={agentHint}>
      <button type="button" className="btn line sm" disabled title="Additional ACP agents are unavailable"><Icon name="plus"/>Add…</button>
    </Row>
  </div></section>;
}

function Highlight({text,query}: {text:string; query:string}) {
  const start = query ? text.toLowerCase().indexOf(query) : -1;
  return start < 0 ? <>{text}</> : <>{text.slice(0,start)}<mark>{text.slice(start,start+query.length)}</mark>{text.slice(start+query.length)}</>;
}

async function changeModels(catalog: Catalog, changes: Array<KbModelChange>) {
  await send('PATCH','/kb/agents/prefs/models',{changes, catalog:catalog.catalog});
  invalidate('agents:prefs');
}

function ProviderRow({ provider, catalog, query = '', connect }: {
  provider: Provider; catalog: Catalog; query?: string; connect:(engine:Engine) => void;
}) {
  const [opened, setOpened] = useState(false);
  const [menu, setMenu] = useState<HTMLElement|null>(null);
  const [remove, setRemove] = useState(false);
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
    setMenu(null); setRemove(false);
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
  const agent = by[0];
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
      {provider.local && <label className="s51-pull" title="Download models in the provider’s own app"><Icon name="download"/>
        <input aria-label="Pull a model" disabled placeholder={'Pull a model in ' + name}/></label>}
    </div>}
    {menu && <Popover anchor={menu} align="end" onClose={() => setMenu(null)}>
      <div role="menu" className="s51-menu">
        <button type="button" className="mi" role="menuitem" onClick={() => {
          setMenu(null); setOpened(true); row.current?.scrollIntoView({block:'center'});
        }}><Icon name="list"/><span className="t">Models…<small>{shown} of {models.length} in the picker</small></span></button>
        <button type="button" className="mi" role="menuitem" onClick={() => { setMenu(null); if (agent) {connect(agent);} }}>
          <Icon name="key-round"/><span className="t">{provider.local ? 'Where it runs…' : provider.custom ? 'Address and key…' : 'Account…'}</span>
        </button>
        <button type="button" className="mi" role="menuitem" disabled={disabled} onClick={() => toggleProvider(hidden)}>
          <Icon name="eye"/><span className="t">{hidden ? 'Show in the picker':'Hide from the picker'}<small>{hidden ? 'Its models come back':'Stays connected'}</small></span>
        </button>
        <div className="hr"/><button type="button" className="mi danger" role="menuitem" onClick={() => { setMenu(null); setRemove(true); }}>
          <Icon name="trash-2"/><span className="t">Remove…</span></button>
      </div>
    </Popover>}
    {remove && <Dialog title={'Remove ' + name + '?'} onClose={() => setRemove(false)}>
      <p>{name} is managed by {by.map(e => names[e]).join(' and ')}. Disconnect it in the agent’s account settings. Chats that used it keep their answers.</p>
      {!hidden && <p className="t-meta">Only want it out of the way? <button type="button" disabled={disabled} className="s51-link" onClick={() => toggleProvider(false)}>Hide it instead</button> — it stays connected.</p>}
      <div className="dialog__foot"><button type="button" className="btn ghost" onClick={() => setRemove(false)}>Cancel</button>
        <button type="button" className="btn danger" disabled title="This provider must be disconnected in the agent’s account settings">Remove</button></div>
    </Dialog>}
  </>;
}

function matchModel(model:Model, q:string) {
  return model.displayName.toLowerCase().includes(q) || model.id.toLowerCase().includes(q);
}

function Connections({catalog,connect}: {catalog:Catalog; connect:(engine:Engine) => void}) {
  const [candidate, setCandidate] = useState<(typeof AVAIL)[number]>();
  const [engine, setEngine] = useState<'hermes'|'opencode'>('hermes');
  const connected = new Set(catalog.providers.map(p => p.id));
  const options = AVAIL.filter(([id]) => !connected.has(id));
  // These are shortcuts, not provider records. Only the native agent can enumerate its routes
  // or request credentials. Never open a second (non-BB) implementation of the same agent.
  return <section className="set-g">
    <h3 className="set-grp">Connect another provider</h3>
    <p className="s51-sub">Connect through Hermes Agent or OpenCode. Each agent lists its supported providers during sign-in.</p>
    <div className="s51-avail">
      {options.map(item => <button type="button" key={item[0]} className="s51-av" onClick={() => setCandidate(item)}>
        <Brand name={item[2]} className="pi--provider"/><span>{item[1]}</span></button>)}
      {!options.length && (['hermes','opencode'] as const).map(id => <button type="button" key={id} className="s51-av" onClick={() => connect(id)}>
        <Brand name={marks[id]}/><span>{names[id]}</span></button>)}
    </div>
    {candidate && <Dialog title={'Connect ' + candidate[1]} className="s51-cnw" hideTitle onClose={() => setCandidate(undefined)}>
      <div className="s51-cn" data-id={candidate[0]}><h3><span className="s51-cn__i"><Brand name={candidate[2]} className="pi--provider"/></span>Connect {candidate[1]}</h3>
        <p className="t-meta">Select {candidate[1]} in the agent’s sign-in prompt. Set up each agent separately.</p>
        <div className="set-list">{(['hermes','opencode'] as const).map(id => <Row key={id} label={names[id]}>
          <Switch label={names[id]} value={engine === id} onChange={on => setEngine(on ? id : id === 'hermes' ? 'opencode':'hermes')}/>
        </Row>)}</div>
        <div className="dialog__foot"><button type="button" className="btn ghost" onClick={() => setCandidate(undefined)}>Cancel</button>
          <button type="button" className="btn fill" onClick={() => {setCandidate(undefined); connect(engine);}}>Connect</button></div>
      </div>
    </Dialog>}
  </section>;
}

export default function Agents() {
  const catalog = useModels();
  const {p:route} = useRoute();
  const [input, setInput] = useState('');
  const query = useDeferredValue(input.trim().toLowerCase());
  const [showHidden, setShowHidden] = useState(false);
  const [setup, setSetup] = useState<Engine>();
  const [custom, setCustom] = useState(false);
  const search = useRef<HTMLInputElement>(null);
  useEffect(() => {
    function focus(e: KeyboardEvent) {
      if (e.key !== '/' || e.metaKey || e.ctrlKey || !elementTarget(e.target) ||
        e.target.closest('input,textarea,[contenteditable=true],.dialog')) {return;}
      e.preventDefault(); search.current?.focus();
    }
    document.addEventListener('keydown',focus);
    return () => document.removeEventListener('keydown',focus);
  }, []);
  const {providers} = catalog;
  const cloud = providers.filter(p => !p.local && !p.custom);
  const visible = cloud.filter(p => !p.hidden);
  const hidden = cloud.filter(p => p.hidden);
  const own = providers.filter(p => p.local || p.custom);
  const hits = query ? providers.filter(p => p.name.toLowerCase().includes(query) || p.models.some(m => matchModel(m,query))) : [];
  const count = hits.reduce((n,p) => n + (p.name.toLowerCase().includes(query) ? p.models.length : p.models.filter(m => matchModel(m,query)).length),0);
  const render = (p:Provider) => <ProviderRow key={p.id} catalog={catalog} provider={p} query={query} connect={setSetup}/>;
  return <>
    <AgentRows key={route.agent} initial={route.agent} catalog={catalog}/>
    <section className="set-g s51-pv" data-row={(!catalog.loading && !hidden.length) || query ? 'pv-hide' : undefined}>
      <div className="s51-pv__h"><h3 className="set-grp">Providers and models</h3>
        <span className="t-meta tnum" id="s51-count">{visible.length} in the picker · {hidden.length} hidden</span></div>
      <label className="s51-q" data-row="pv-find"><Icon name="search"/>
        <input id="s51-q" type="search" placeholder="Find a model or a provider" aria-label="Find a model or a provider"
          autoComplete="off" spellCheck={false} ref={search} value={input} onChange={e => setInput(e.target.value)}/><kbd>/</kbd></label>
      {catalog.failures.map((entry,i) => <Failure key={i} {...entry}/>)}
      <div id="s51-pvs">
        {query ? hits.length ? <>
          <p className="s51-found">{count} model{count === 1 ? '':'s'} in {hits.length} provider{hits.length === 1 ? '':'s'}
            {hits.some(p => p.hidden) && ' · hidden providers included'}</p>
          <div className="set-list s51-list">{hits.map(render)}</div></> :
          <p className="s51-found">No model or provider matches «{query}». <button type="button" className="s51-link"
            onClick={() => document.querySelector('.s51-avail')?.scrollIntoView({block:'center'})}>Connect another provider</button></p> : <>
          <div className="set-list s51-list">{visible.map(render)}</div>
          {!!hidden.length && <><button type="button" className="s51-fold" aria-expanded={showHidden} data-row="pv-hide" onClick={() => setShowHidden(!showHidden)}>
            <span className="s51-chev" aria-hidden="true"><Icon name="chevron-right"/></span>Hidden · {hidden.length}
            <small>Connected, but not in the model picker</small><span className="s51-stack">{hidden.slice(0,6).map(p =>
              <Brand key={p.id} name={icon(p.id)} className="pi--provider"/>)}</span></button>
            {showHidden && <div className="set-list s51-list s51-list--hid">{hidden.map(render)}</div>}</>}
          {!cloud.length && <p className="s51-found">{catalog.loading ? 'Checking agents…':'Connect an agent to see its models.'}</p>}
        </>}
      </div>
    </section>
    <section className="set-g"><h3 className="set-grp">On this computer and your own</h3>
      <div className="set-list s51-list" data-row="pv-ollama">
        {!query && own.map(render)}
        <Row id="pv-custom" label="Add a custom model" hint="Any server that speaks the OpenAI API — vLLM, llama.cpp, a lab server">
          <button type="button" className="btn line sm" onClick={() => setCustom(true)}><Icon name="plus"/>Add…</button>
        </Row>
      </div>
    </section>
    <Connections catalog={catalog} connect={setSetup}/>
    {custom && <Dialog title="Add a custom model" className="s51-cnw" onClose={() => setCustom(false)}>
      <div className="s51-cu"><p className="t-meta">Set the base URL, key and model name in your agent’s setup. The agent reports its available models to SKAZ.</p>
        <div className="s51-form"><label><span>Used by</span><span className="s51-by">
          {(['opencode','hermes'] as const).map(id => <button type="button" key={id} aria-label={names[id]} className="chip sm" onClick={() => { setCustom(false); setSetup(id); }}>{names[id]}</button>)}
        </span></label></div>
        <div className="dialog__foot"><button type="button" className="btn ghost" onClick={() => setCustom(false)}>Cancel</button></div>
      </div>
    </Dialog>}
    {setup && <Dialog title={names[setup]} hideTitle onClose={() => setSetup(undefined)}>
      <AgentSetup engine={setup} back={() => setSetup(undefined)}/>
    </Dialog>}
  </>;
}
