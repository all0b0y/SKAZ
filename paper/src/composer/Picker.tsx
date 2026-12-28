import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import { isFreeModel, isLocalProvider, requiresProviderReview } from '../../../frontend/src/api/bbAccountRoutes'
import { AnimalLoader } from '../shared/AnimalLoader'
import { api, Brand, go, Icon, invalidate, Popover, report, send, toast } from '../core'
import type { BbChatSnapshot, BbProviderEngine, BbProviderModel, BbProviderStatus } from '../types'
import { engineNames, methods, statusLabel, useCatalog, usePrefs, useStatuses } from '../settings/providers'
import { ProviderMark } from '../settings/AccountForm'
import { accountRoute, accountState, activeAccount, agentLabels, routeProblem, source, useAccounts } from '../settings/accounts'
import type { Account, AccountList } from '../settings/accounts'
import { PROVIDER_LABELS } from '../settings/paperObjects'
import { effortNames, notes } from './paper'
import { accountProvider, engines, isEngine, modelList, modelName, routeName } from './models'
import type { DraftStore } from './drafts'
import { Continuation } from './Continuation'
import './accountPicker.css'

const providerNames = new Map<string,string>(PROVIDER_LABELS.map(([id,label]) => [id,label]))
const zen = providerNames.get('zen')
if (zen) {providerNames.set('opencode-zen', zen)}
providerNames.set('opencode-go', 'OpenCode Go')
const Setup = lazy(async () => ({default: (await import('../settings/AgentSetup')).AgentSetup}))
const knownEffort = (level:string): level is keyof typeof effortNames => Object.hasOwn(effortNames,level)
const effortName = (s: string) => knownEffort(s) ? effortNames[s] : s.charAt(0).toUpperCase() + s.slice(1)
const short = (s: string) => s.replace(/^GPT-/i, '').replace(/^Claude /i, '')
const ready = (s?: BbProviderStatus) => s?.enabled && (s.health === 'ready' || s.health === 'detected')
export interface Choice { engine: BbProviderEngine, model: string | null, effort: string | null }

const remembered = new Map<string,string>()
function level(model:BbProviderModel, requested?:string|null) {
  return requested && model.reasoning.includes(requested) ? requested :
    model.defaultReasoning && model.reasoning.includes(model.defaultReasoning) ? model.defaultReasoning : model.reasoning[0] ?? null
}
export function usePicker(chat: BbChatSnapshot | undefined, open: boolean, adoptable = false, store?: DraftStore) {
  const prefs = usePrefs()
  const accounts = useAccounts()
  // Re-entering Chats should not restart provider discovery for the compact label.
  const status = useStatuses(true, !open)
  const [confirmed, set] = useState<Choice | undefined>(() => !chat ? store?.read().choice : undefined)
  const [staged,stage] = useState<Choice>()
  const lastSaved = useRef(confirmed)
  const picked = staged ?? confirmed
  const [saving, wait] = useState(false)
  const pending = useRef(Promise.resolve())
  const lockedEngine = !!chat && !adoptable
  const preferred = chat?.engine ?? prefs.data?.default
  const engine = picked?.engine ?? (isEngine(preferred) ? preferred : 'codex')
  const last = prefs.data?.last_choices[engine]
  const providerId = engines[engine].id
  // A conversation SKAZ has just made, about a topic, a paper or a recording, has no model yet: it opens like New chat.
  const saved = picked ?? (chat && (chat.model || !adoptable) ? chat : last)
  const selected = saved?.model
  const available = (key: BbProviderEngine) => status.data?.find(s => s.id === engines[key].id)
  const enabled = (!lockedEngine || isEngine(chat.engine)) && ready(available(engine))
  const models = useCatalog(engine, preferred || picked ? available(engine) : undefined, selected, !open)
  const list = useMemo(() => modelList(engine, models.data ?? [], prefs.data), [engine, models.data, prefs.data])
  // A missing route in a bound multi-provider thread cannot authorize today's default.
  const allowDefault = !lockedEngine || (picked ? !chat.chainChoices?.[engine] : engine === 'codex')
  const active = selected ? list.find(m => m.id === selected) : allowDefault ? list.find(m => m.isDefault && m.active) : undefined
  const model = active?.id ?? selected ?? null
  const display = active?.displayName || (model ? modelName(engine,{id:model,displayName:model}) : engines[engine].name)
  const existing = saved?.effort
  const efforts = active?.reasoning ?? []
  const effort = active ? level(active, existing) : null
  const provider = active && accountProvider(engine,active)
  const selectedAccount = provider ? accountsFor(accounts.data,engine).match(provider) : undefined
  const refused = selectedAccount === null
  const needsAccount = !isLocalProvider(provider) && !isFreeModel(provider,model)
  const requiresChoice = !lockedEngine && prefs.data?.requires_agent_choice === true
  const checkRoute = needsAccount || accounts.data?.route_problems || accounts.data?.applied
  const accountProblem = requiresChoice && !picked ? 'Choose a default agent before sending.' : provider ? (
    accounts.error && needsAccount ? 'Couldn’t confirm the selected account.' :
    (checkRoute && accounts.data && routeProblem(accounts.data,engine,provider)) ||
    (needsAccount && !refused && accounts.data?.active && (!selectedAccount || selectedAccount.external_agent)
      ? 'Select an account for this provider in Settings before sending.' :
    selectedAccount && !selectedAccount.external_agent && accountState(selectedAccount,engine) === 'unchecked'
      ? 'Check this account in Settings before sending.' : undefined)
  ) : undefined
  // A free or local route may have been explicitly disconnected in this profile.
  const checkingAccount = accounts.loading
  const verified = !!(active?.active && enabled && !refused && !status.error && !prefs.error && !models.error && !models.loading &&
    !checkingAccount && !accountProblem && (!needsAccount || accounts.data))
  const requiresTransfer = (next:Choice) => {
    if (!lockedEngine) {return false}
    if (next.engine !== chat.engine) {return true}
    return requiresProviderReview(engines[next.engine].id, confirmed?.model ?? chat.model, next.model,
      (_provider,id) => engine === next.engine ? list.find(m => m.id === id)?.routeProviderId : undefined)
  }
  const switchingAgent = !!staged && requiresTransfer(staged)
  const hasDraft = !!(store?.read().current.text || store?.read().current.refs.length)
  useEffect(() => {
    if (hasDraft && !chat && store && verified && !staged && !store.read().choice) {store.patch({choice:{engine,model,effort}})}
  }, [store,hasDraft,chat,verified,staged,engine,model,effort])
  const preferredEffort = (key:BbProviderEngine, id:string) => {
    const previous = prefs.data?.last_choices[key]
    const value = remembered.get(key+'::'+id) ?? (previous?.model === id ? previous.effort : undefined)
    const entry = key === engine && list.find(m => m.id === id)
    return entry ? level(entry,value) : null
  }
  const blocked = active?.active === false || (model && prefs.data?.providers[engine + '::' + routeName(engine, model)] === false)
  const apply = useCallback((next: Choice) => {
    const previous = confirmed
    set(next)
    wait(true)
    const write: Promise<void> = pending.current.then(async () => {
      if (chat) {
        const response = await api.bbChat?.({op:'configure', chatId:chat.id, providerId:engines[next.engine].id, model:next.model, reasoning:next.effort})
        if (response?.kind !== 'done') {throw new Error(response?.kind === 'error' ? response.message : 'Unable to configure the chat.')}
        lastSaved.current = next
        invalidate('chats:thread:'+chat.id)
        if (adoptable && (requiresChoice || next.engine !== (previous?.engine ?? chat.engine))) {
          await send('PUT', '/kb/chats/last-choice', next)
          await send('PUT', '/kb/agents/prefs/default', {engine:next.engine})
          if (pending.current === write) {invalidate('agents:prefs')}
        }
      } else {
        await send('PUT', '/kb/chats/last-choice', next)
        if (requiresChoice || next.engine !== (previous?.engine ?? prefs.data?.default)) {await send('PUT','/kb/agents/prefs/default',{engine:next.engine})}
        if (pending.current === write) {invalidate('agents:prefs')}
      }
      lastSaved.current = next
      if (next.effort && next.model) {remembered.set(next.engine+'::'+next.model,next.effort)}
      if (pending.current === write && !chat) {store?.patch({choice:next})}
    }).catch((error: unknown) => {
      if (pending.current === write) {
        set(lastSaved.current)
        if (chat) {invalidate('chats:thread:'+chat.id)}
        if (!lockedEngine) {invalidate('agents:prefs')}
      }
      report(error)
    }).finally(() => { if (pending.current === write) {wait(false)} })
    pending.current = write
  },[adoptable,chat,confirmed,lockedEngine,prefs.data?.default,requiresChoice,store])
  const change = (next:Choice) => {
    if (requiresTransfer(next)) {stage(next);return}
    if (next.engine !== engine && next.model) {stage(next);return}
    stage(undefined)
    if (next.model) {
      const entry = list.find(row => row.id === next.model && row.active)
      if (!entry || models.error) {toast('This model is unavailable. Refresh the list or choose another.');return}
      apply({...next,effort:level(entry,next.effort)})
    } else {apply(next)}
  }
  if (switchingAgent && !open) {stage(undefined)}
  // Resolve a favorite against its own catalog, after the agent switch.
  // The selection may change again before the catalog request returns.
  useEffect(() => {
    if (!staged || switchingAgent || !verified || !active) {return}
    let current = true
    queueMicrotask(() => {
      if (!current) {return}
      stage(undefined)
      apply({engine,model:active.id,effort:level(active,staged.effort ?? remembered.get(engine+'::'+active.id))})
    })
    return () => {current = false}
  }, [staged, switchingAgent, verified, active, engine, apply])
  const setProviders = async (routes: Array<string>, value: boolean) => {
    const changes = routes.map(provider => ({kind:'provider', engine, provider, value}))
    await send('PATCH', '/kb/agents/prefs/models', {changes, catalog:{[engine]:list.map(m => m.id)}})
    invalidate('agents:prefs')
  }
  const setFavorite = async (id: string, value: boolean) => {
    await send('PATCH', '/kb/agents/prefs/models', {changes:[{kind:'favorite', engine, model:id, value}], catalog:{[engine]:list.map(m => m.id)}})
    invalidate('agents:prefs')
  }
  // The button shows the model alone; the route behind it is one hover away.
  const route = model && accountProvider(engine, active ?? {id:model,routeProviderId:null})
  const destination = route && route !== engine ? providerNames.get(route) ?? route : ''
  const payment = verified && selectedAccount && !selectedAccount.external_agent && source(selectedAccount)
  const via = [agentLabels[engine], display, destination, payment && payment !== destination && payment].filter(Boolean).join(' · ')
  return { status, setProviders, setFavorite, via, prefs: prefs.data, error: prefs.error ?? status.error, enabled, none: !!status.data && !status.data.some(ready),
    models, available, engine, providerId, model, display, effort, efforts, change, list, saving, blocked,
    accountId:selectedAccount?.id, accountRevision:accounts.data?.revision,
    preferredEffort, verified, chat, switchingAgent, requiresTransfer, requiresChoice, staged, accounts, refused, accountProblem, destination, payment, cancel: () => stage(undefined),
    loading: prefs.loading || status.loading || models.loading || checkingAccount,
    // The saved choice is known before the agent answers. The button names it from the start.
    savedEffort: !active && !models.error ? existing : undefined,
    retry: () => { if (prefs.error) {prefs.reload()} if (status.error) {status.reload()} },
    existing: lockedEngine, ready: !!prefs.data && !!status.data }
}
type PickerState = ReturnType<typeof usePicker>
/** Models of one provider shown before "older". */
const SHORT = 5

export function Auth({where, open}: { where:'composer'|'picker', open: () => void }) {
  return <div className="a50-auth" data-where={where}><span><b>No agent is ready</b>
    <small>Enable an agent or check its connection.</small></span><button type="button" className="btn fill sm" data-act="a50-open" data-id="*" onClick={open}>Set up</button></div>
}

export function ChoiceLabel({ picker }: {picker: PickerState}) {
  const effort = picker.effort ?? (picker.loading || picker.error ? picker.savedEffort : undefined)
  return <><Brand name={picker.engine}/><span className="pk-btn__m">{short(picker.display)}</span>
    {effort && <span className="pk-btn__e">{effortName(effort)}</span>}<Icon name="chevron-down"/></>
}

// A model selects a route. The backend picks its actual account, independently of
// verification. Never label a backup as active when a browser sign-in has failed.
function accountsFor(data: AccountList | undefined, engine: BbProviderEngine) {
  const assigned = data?.agents[engine].flatMap(id => data.accounts.filter(account => account.id === id)) ?? []
  const failed = assigned.filter(account => accountState(account,engine) === 'refused')
  const byProvider = new Map<string,Account | null>()
  for (const account of assigned) {
    const provider = accountRoute(engine,account.provider)
    if (byProvider.has(provider) || !data) {continue}
    const current = activeAccount(data,engine,provider)
    if (!current && account.external_agent) {continue}
    byProvider.set(provider,current && accountState(current,engine) !== 'refused' ? current : null)
  }
  const match = (provider:string) => byProvider.get(accountRoute(engine,provider))
  return {assigned, failed, match}
}

export function Picker({picker:p, anchor, close, busy = false, onStop}: {picker:PickerState, anchor:HTMLElement, close:()=>void, busy?:boolean, onStop?:()=>void}) {
  const [linking,lock] = useState(false)
  function dismiss() {if (!linking) {p.cancel();close()}}
  const [setup, show] = useState<BbProviderEngine | '*'>()
  const selectedAgent = useRef<HTMLButtonElement>(null)
  // The popover is portalled after the composer. Leaving focus on the
  // trigger would put Send, behind the open picker, next in the Tab order.
  useLayoutEffect(() => {
    if (!setup) {selectedAgent.current?.focus({preventScroll:true})}
  }, [setup])
  const [sources, showSources] = useState(false)
  const [switching, setSwitching] = useState(false)
  const [starring, setStarring] = useState(false)
  const accounts = p.accounts
  const [limit, setLimit] = useState(50)
  const [older, showOlder] = useState(false)
  const [full, showAll] = useState(false)
  const { engine, effort, efforts, model, list, prefs, accountId } = p
  const index = Math.max(0, efforts.indexOf(effort || ''))
  const slider: CSSProperties & {'--n':number,'--i':number} = {'--n':efforts.length,'--i':index}
  const {assigned, failed, match} = accountsFor(accounts.data, engine)
  const grouped = new Map<string, {label:string; provider:string; rows:Array<BbProviderModel>; order:number}>()
  const nameOf = (provider:string) => accounts.data?.providers.find(item => item.id === provider)?.label ||
    providerNames.get(provider) || (provider === engine ? agentLabels[engine] : provider.replace(/^custom:/,''))
  const providers = new Map<string, {label:string; routes:Set<string>; on:boolean}>()
  let total = 0, excluded = 0
  for (const entry of list) {
    const provider = accountProvider(engine,entry)
    const account = match(provider)
    const known = providers.get(provider) ?? {label:account?.label || nameOf(provider), routes:new Set<string>(), on:false}
    known.routes.add(entry.provider)
    known.on ||= entry.active
    providers.set(provider,known)
    if (!entry.active) {continue}
    if (account === null) {continue}
    if (!entry.visible && entry.id !== model && !older) { excluded++; continue }
    if (++total > limit) {continue}
    const key = account?.id ?? 'route:' + provider
    if (!grouped.has(key)) {
      grouped.set(key,{label:known.label, provider:account?.provider ?? provider, rows:[], order:account ? assigned.indexOf(account) : assigned.length})
    }
    grouped.get(key)?.rows.push(entry)
  }
  // A provider opens with its newest models and the chosen one. One leftover is shown, not hidden behind a button.
  let folded = 0
  if (!full) {
    for (const group of grouped.values()) {
      if (group.rows.length <= SHORT + 1) {continue}
      const chosen = group.rows.findIndex(m => m.id === model)
      const rows = group.rows.filter((_,i) => i === chosen || i < (chosen >= SHORT ? SHORT - 1 : SHORT))
      folded += group.rows.length - rows.length
      group.rows = rows
    }
  }
  const agents = engineNames.filter(k => !prefs?.hidden_agents.includes(k) || k === engine)
  const start = (key: BbProviderEngine, favorite?: string) => {
    if (linking) {return}
    if (!p.status.data) { toast('Checking which agents are ready…', 'info'); return }
    if (!ready(p.available(key))) { show(key); return }
    if (key === engine && !favorite && !p.requiresChoice) {return}
    const saved = p.chat?.chainChoices?.[key] ?? prefs?.last_choices[key]
    if (p.switchingAgent && p.chat?.engine === key && !favorite) {p.cancel();return}
    const id = favorite ?? saved?.model ?? null
    p.change({engine:key,model:id,effort:id && (p.preferredEffort(key,id) ?? (saved?.model === id ? saved.effort : null))})
    if (favorite && !p.requiresTransfer({engine:key,model:id,effort:null})) {close()}
    else { setLimit(50); showOlder(false); showAll(false) }
  }
  const on = [...providers.values()].filter(item => item.on).length
  const toggle = async (id: string, value: boolean) => {
    const item = providers.get(id)
    if (!item || switching) {return}
    const routes = [...item.routes]
    const current = list.find(m => m.id === model)
    // A chat must not stay on a model the user has just switched off.
    const free = list.filter(m => m.visible && !item.routes.has(m.provider) && match(accountProvider(engine,m)) !== null)
    const next = !value && current && item.routes.has(current.provider) ? free.find(m => m.isDefault) ?? free[0] : undefined
    const selectFallback = (m: typeof next) => m && p.change({engine,model:m.id,
      effort:p.preferredEffort(engine,m.id)})
    setSwitching(true)
    try {
      await p.setProviders(routes,value)
      selectFallback(next)
      if (!value) {
        toast(item.label + ' is off' + (next && !p.existing ? ' · now using ' + next.displayName : ''), 'info', {label:'Undo', onClick:async () => {
          await p.setProviders(routes,true)
          if (next) {selectFallback(current)}
        }})
      }
    } catch (error) {report(error)}
    finally {setSwitching(false)}
  }
  const selectEffort = (v: string) => p.change({engine,model,effort:v})
  const starred = new Set(prefs?.favorites.map(f => f.engine + '\n' + f.model))
  const star = async (id: string, value: boolean) => {
    if (starring) {return}
    setStarring(true)
    try {await p.setFavorite(id, value)} catch (error) {report(error)}
    finally {setStarring(false)}
  }
  const favorites = prefs?.favorites.filter(f => {
    if (!isEngine(f.engine) || !agents.includes(f.engine) ||
      prefs.providers[f.engine + '::' + routeName(f.engine, f.model)] === false) {return false}
    const item = f.engine === engine && list.find(m => m.id === f.model)
    const provider = item ? accountProvider(f.engine, item) : accountProvider(f.engine, {id:f.model, routeProviderId:null})
    return accountsFor(accounts.data,f.engine).match(provider) !== null
  }) ?? []
  function settings(account: string) {
    close()
    go('settings',{tab:'ai',account})
  }
  const emptyModels = !grouped.size && !failed.length && !p.models.error
  const loadingModels = emptyModels && !p.error && (p.models.loading || p.status.loading)
  return <Popover anchor={anchor} side="top" className={setup ? "pk" : "pk p54-picker"} label="Agent, model and reasoning" onClose={dismiss}>
    {setup ? <div className="pk50-sheet">
      {setup === '*' ? <div className="a50"><button type="button" className="a50__back" data-act="a50-back" onClick={() => show(undefined)}><Icon name="arrow-left"/>Agents</button>
        <div className="a50__h"><div><b>Sign in to one agent</b><small>One is enough to start. You can add the others later in Settings.</small></div></div>
        <div className="set-list a50__rows">{agents.filter(isEngine).map(key => <div key={key} className="set-row">
          <div className="set-row__l a50__who"><Brand name={key}/><span><b>{engines[key].name}</b><small>{methods[key]}</small></span></div>
          <div className="set-row__c"><button type="button" className="btn line sm" data-act="a50-open" data-id={key} onClick={() => show(key)}>Sign in</button></div></div>)}</div></div>
        : <Suspense fallback={<AnimalLoader size="panel" label="Loading…"/>}><Setup engine={setup} back={() => show(undefined)}/></Suspense>}
    </div> : <>
      {p.none && <Auth where="picker" open={() => show('*')}/>}
      {!!favorites.length && <div className="pk-favs" role="group" aria-label="Favorites"
        onWheel={e => { if (e.deltaY && !e.deltaX) {e.currentTarget.scrollLeft += e.deltaY} }}>
        <span className="pk-favs__l">Favorites</span>{favorites.map((f,i) => {
        const key = f.engine
        if (!isEngine(key)) {return null}
        const title = (engine === key && list.find(m => m.id === f.model)?.displayName) || modelName(key,{id:f.model,displayName:f.model})
        const reason = p.preferredEffort(key,f.model)
        return <button type="button" className="pk-fav" key={key + f.model} data-act="pk-fav" data-i={i} aria-pressed={key === engine && f.model === model}
          disabled={linking} data-tip={engines[key].name + ' · ' + title} onClick={() => start(key,f.model)}>
          <Brand name={key}/><b>{short(title)}</b>{reason && <span>{effortName(reason)}</span>}</button>
      })}</div>}
      <div className="pk-grid">
        <div className="pk-col pk-agents" role="group" aria-label="Agent">
          {agents.map(key => {
            const status = p.available(key)
            const update = status?.canUpdate || status?.health === 'unsupported_version'
            const off = p.status.data && !ready(status)
            return <div className="pk-agent" key={key} data-off={off ? update ? 'update' : 'signin' : undefined}>
              <button type="button" className="pk-row" data-act="pk-agent" data-id={key} aria-pressed={key === engine}
                ref={key === engine ? selectedAgent : undefined}
                aria-label={off ? agentLabels[key]+' '+statusLabel(status) : undefined}
                disabled={linking} onClick={() => start(key)}>
                <Brand name={key}/><span className="t"><b>{agentLabels[key]}</b>{off ? <small>{statusLabel(status)}</small> : update && <small>Update available</small>}</span></button>
              {update && <button type="button" className="pk-link" data-act="pk-state" data-id={key} onClick={() => show(key)}>Update</button>}
            </div>
          })}
          {p.status.error && <p className="pk-note" role="alert">Couldn’t check the agents.
            <button type="button" className="pk-more" onClick={p.status.reload}>Retry</button></p>}

        </div>
        <div className="pk-col pk-mcol">
          {providers.size > 1 && <div className="pk-src" data-open={sources || undefined}>
            <button type="button" className="mi" aria-expanded={sources} onClick={() => showSources(!sources)}>
              <span className="t">Providers</span><span className="pk-src__n tnum">{on} of {providers.size} on</span><Icon name="chevron-down"/></button>
            {sources && <div role="group" aria-label="Providers">{[...providers].map(([id,item]) =>
              <div className="pk-src__r" key={id} data-off={!item.on || undefined}>
                <span className="p54-picker__mark"><ProviderMark id={id}/></span><span className="t">{item.label}</span>
                <span title={item.on && on === 1 ? 'One provider has to stay on' : undefined}>
                  <button type="button" className="switch sm" role="switch" aria-label={item.label} aria-checked={item.on}
                    disabled={switching || (item.on && on === 1)} onClick={() => void toggle(id,!item.on)}/></span>
              </div>)}</div>}
          </div>}
          <div className="pk-models" role="group" aria-label="Model" data-agent={engine} key={engine}
            onScroll={e => {
              const x = e.currentTarget
              if (limit < total && x.scrollTop + x.clientHeight > x.scrollHeight - 80) {setLimit(limit + 50)}
            }}>
            {accounts.error && <p className="pk-note" role="alert">Couldn’t load accounts.
              <button type="button" onClick={accounts.reload}>Retry</button></p>}
            {[...grouped].sort(([,a],[,b]) => a.order - b.order).map(([key,{label,provider,rows}]) =>
              <div key={key} role="group" aria-label={label}>
                <div className="pop__sec">{label}</div>
                {rows.map(m => {
                  const marked = starred.has(engine + '\n' + m.id)
                  const name = m.displayName || m.id
                  return <div className="pk-mrow" key={m.id}>
                    <button type="button" className={'mi pk-model' + (m.id === model ? ' is-hl' : '')}
                      data-act="pk-model" data-id={m.id} aria-pressed={m.id === model}
                      onClick={() => p.change({engine,model:m.id,effort:p.preferredEffort(engine,m.id)})}>
                      <span className="p54-picker__mark"><ProviderMark id={provider}/></span><span className="t">{name}</span>
                      {model === m.id && <Icon name="check" className="ck"/>}
                    </button>
                    <button type="button" className="pk-star" data-act="pk-star" data-id={m.id} aria-pressed={marked} disabled={starring}
                      aria-label={marked ? 'Remove ' + name + ' from favorites' : 'Add ' + name + ' to favorites'}
                      onClick={() => void star(m.id, !marked)}><Icon name="star"/></button>
                  </div>
                })}
              </div>)}
            {!!p.enabled && !p.loading && !accounts.error && (!p.verified || p.models.error) && <p className="pk-note" role="alert">
              {p.models.error?.message ?? p.accountProblem ?? (p.refused ? 'Check this account in Settings.' : model ? 'This model is no longer available.' : 'Choose a model to send.')}
              {p.accountProblem && accountId && !p.requiresChoice &&
                <button type="button" className="pk-more" onClick={()=>settings(accountId)}>Check account</button>}
              <button type="button" className="pk-more" onClick={p.accountProblem ? accounts.reload : p.models.reload}>Retry</button></p>}
            {emptyModels && <p className="pk-note">{p.error?.message ??
              (loadingModels ? <span role="status"><AnimalLoader size="inline"/> Loading…</span> : 'No models available.')}</p>}
            {folded > 0 && <button type="button" className="pk-more" data-act="pk-more" onClick={() => {showAll(true);showOlder(true)}}>{folded + excluded + Math.max(0,total-limit)} older</button>}
            {!folded && total > limit && <button type="button" className="pk-more" data-act="pk-more" onClick={() => setLimit(limit+50)}>{total-limit} older</button>}
            {!folded && excluded > 0 && total <= limit && <button type="button" className="pk-more" data-act="pk-more" onClick={() => {setLimit(limit + 50);showOlder(true)}}>{excluded} older</button>}
          </div>
          <div className="hr"/>
          {failed.filter(account => providers.get(account.provider)?.on !== false).map(account => <button type="button" className="mi p54-picker__failed" key={account.id} onClick={() => settings(account.id)}>
            <span className="p54-picker__mark"><ProviderMark id={account.provider}/></span><span className="t">{account.label}<small>{account.kind === 'key' ? 'Key refused' :
              account.kind === 'signin' ? 'Sign in' : 'Connection failed'}</small></span>
            <span className="b54-more">Fix</span></button>)}
          <button type="button" className="mi" onClick={() => settings('add')}><Icon name="plus"/><span className="t">Add an account</span></button>
        </div>
        <div className="pk-col pk-effort">
          <div className="pk-eff__h"><span>Reasoning</span>{effort && <b>{effortName(effort)}</b>}</div>
          {efforts.length > 1 ? <>
            <div className="pk-eff" role="radiogroup" aria-label="Reasoning" style={slider}>
              <span className="pk-eff__fill" aria-hidden="true"/>
              {efforts.map((level,i) => <button type="button" key={level} role="radio" data-act="pk-effort" data-id={level}
                aria-checked={i === index} aria-label={effortName(level)} tabIndex={i === index ? 0 : -1}
                data-on={i <= index ? '' : undefined} onClick={() => selectEffort(level)}
                onKeyDown={e => {
                  const to = e.key === 'Home' ? 0 : e.key === 'End' ? efforts.length-1 : e.key === 'ArrowLeft' ? i-1 : e.key === 'ArrowRight' ? i+1 : -1
                  const value = efforts[to]
                  if (value) {
                    e.preventDefault()
                    selectEffort(value)
                    e.currentTarget.parentElement?.querySelectorAll('button')[to]?.focus()
                  }
                }}><i/></button>)}
            </div><div className="pk-eff__ends"><span>Quicker</span><span>Deeper</span></div>
            <p className="pk-eff__note">{effort && knownEffort(effort) && notes[effort]}</p></> :
            p.loading ? <p className="pk-note" role="status">{!loadingModels && <AnimalLoader size="icon"/>} Checking reasoning options…</p> :
            !p.verified ? <p className="pk-note">Choose an available model.</p> :
            <p className="pk-note">{agentLabels[engine]} picks its own reasoning.<small>There is nothing to tune here.</small></p>}
        </div>
      </div>
      {p.switchingAgent && p.chat && <Continuation key={JSON.stringify([p.chat.id,engine])} chat={p.chat} destination={p.destination} accountId={p.accountId} choice={{engine,model,effort}} verified={p.verified}
        accountRevision={p.accountRevision} busy={busy} onStop={onStop} close={dismiss} lock={lock}/>}
      <div className="pk-foot"><span className="pk-sum">{[agentLabels[engine], p.payment || p.destination, model && p.display, effort && effortName(effort)].filter(Boolean).join(' · ')}</span>
        <span className="pk-note2">{p.existing ? 'this chat' : 'default for new chats'}</span><kbd className="pk-esc">esc</kbd></div>
    </>}
  </Popover>
}
