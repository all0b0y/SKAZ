import { Fragment, lazy, Suspense, useMemo, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import { api, Brand, go, Icon, invalidate, Popover, report, send, toast } from '../core'
import type { BbChatSnapshot, BbProviderEngine, BbProviderModel, BbProviderStatus } from '../types'
import { allAgents, marks, names, methods, unsupported, useCatalog, usePrefs, useStatuses } from '../settings/providers'
import { PROVIDER_LABELS } from '../settings/paperObjects'
import { effortNames, notes } from './paper'
import { engines, isEngine, modelList, routeName } from './models'

const providerNames = new Map<string,string>(PROVIDER_LABELS.map(([id,label]) => [id,label]))
const Setup = lazy(async () => ({default: (await import('../settings/AgentSetup')).AgentSetup}))
const knownEffort = (level:string): level is keyof typeof effortNames => Object.hasOwn(effortNames,level)
const effortName = (s: string) => knownEffort(s) ? effortNames[s] : s.charAt(0).toUpperCase() + s.slice(1)
const short = (s: string) => s.replace(/^GPT-/i, '').replace(/^Claude /i, '')
const ready = (s?: BbProviderStatus) => s?.enabled && (s.health === 'ready' || s.health === 'detected')
interface Choice { engine: BbProviderEngine, model: string | null, effort: string | null }

export function usePicker(chat: BbChatSnapshot | undefined, open: boolean) {
  const prefs = usePrefs()
  // Re-entering Chats should not restart provider discovery for the compact label.
  const status = useStatuses(true, !open)
  const [picked, set] = useState<Choice>()
  const [saving, wait] = useState(false)
  const pending = useRef(Promise.resolve())
  const preferred = chat?.engine ?? prefs.data?.default
  const engine = picked?.engine ?? (isEngine(preferred) ? preferred : 'codex')
  const last = prefs.data?.last_choices[engine]
  const providerId = engines[engine].id
  const selected = picked ? picked.model : chat ? chat.model : last?.model
  const available = (key: BbProviderEngine) => status.data?.find(s => s.id === engines[key].id)
  const enabled = (!chat || isEngine(chat.engine)) && ready(available(engine))
  const models = useCatalog(engine, preferred || picked ? available(engine) : undefined, selected, !open)
  const list = useMemo(() => modelList(engine, models.data ?? [], prefs.data), [engine, models.data, prefs.data])
  const active = selected ? list.find(m => m.id === selected) : list.find(m => m.isDefault && m.active)
  const model = active?.id ?? selected ?? null
  const display = active?.displayName || model || engines[engine].name
  const existing = picked ? picked.effort : chat ? chat.effort : last?.effort
  const efforts = active?.reasoning ?? []
  const effort = active ? (existing && efforts.includes(existing) ? existing : active.defaultReasoning || efforts[0] || null) : existing || null
  const blocked = active?.active === false || (model && prefs.data?.providers[engine + '::' + routeName(engine, model)] === false)
  const change = (next: Choice) => {
    if (chat && next.engine !== chat.engine) {return toast('Start a new chat to use a different agent.')}
    set(next)
    wait(true)
    const write: Promise<void> = pending.current.then(async () => {
      if (chat) {
        const response = await api.bbChat?.({op:'configure', chatId:chat.id, model:next.model, reasoning:next.effort})
        if (response?.kind !== 'done') {throw new Error(response?.kind === 'error' ? response.message : 'Unable to configure the chat.')}
      } else {
        await send('PUT', '/kb/chats/last-choice', next)
        if (next.engine !== engine) {await send('PUT','/kb/agents/prefs/default',{engine:next.engine})}
        if (pending.current === write) {invalidate('agents:prefs')}
      }
    }).catch((error: unknown) => {
      if (pending.current === write) {
        set(undefined)
        if (!chat) {invalidate('agents:prefs')}
      }
      report(error)
    }).finally(() => { if (pending.current === write) {wait(false)} })
    pending.current = write
  }
  return { status, prefs: prefs.data, error: prefs.error ?? status.error, enabled, none: !!status.data && !status.data.some(ready),
    models, available, engine, providerId, model, display, effort, efforts, change, list, saving, blocked,
    loading: prefs.loading || status.loading || models.loading,
    existing: !!chat, ready: !!prefs.data && !!status.data }
}
type PickerState = ReturnType<typeof usePicker>

export function Auth({where, open}: { where:'composer'|'picker', open: () => void }) {
  return <div className="a50-auth" data-where={where}><span><b>No agent is signed in yet</b>
    <small>Sign in to one, and SKAZ can answer.</small></span><button type="button" className="btn fill sm" data-act="a50-open" data-id="*" onClick={open}>Sign in</button></div>
}

export function ChoiceLabel({ picker }: {picker: PickerState}) {
  return <><Brand name={picker.engine}/><span className="pk-btn__m">{short(picker.display)}</span>
    {picker.effort && <span className="pk-btn__e">{effortName(picker.effort)}</span>}<Icon name="chevron-down"/></>
}

export function Picker({picker:p, anchor, close}: {picker:PickerState, anchor:HTMLElement, close:()=>void}) {
  const [setup, show] = useState<BbProviderEngine | '*'>()
  const [limit, setLimit] = useState(50)
  const [older, showOlder] = useState(false)
  const { engine, effort, efforts, model, list, prefs } = p
  const index = Math.max(0, efforts.indexOf(effort || ''))
  const slider: CSSProperties & {'--n':number,'--i':number} = {'--n':efforts.length,'--i':index}
  const grouped = new Map<string, Array<BbProviderModel>>()
  const hidden = new Set<string>()
  let total = 0, excluded = 0
  for (const entry of list) {
    if (!entry.active) { hidden.add(entry.provider); continue }
    if (!entry.visible && entry.id !== model && !older) { excluded++; continue }
    if (++total > limit) {continue}
    if (!grouped.has(entry.provider)) {grouped.set(entry.provider, [])}
    grouped.get(entry.provider)?.push(entry)
  }
  const agents = allAgents.filter(k => !prefs?.hidden_agents.includes(k) || k === engine)
  const start = (key: BbProviderEngine, favorite?: string) => {
    if (!ready(p.available(key))) { show(key); return }
    if (key === engine && !favorite) {return}
    const saved = prefs?.last_choices[key]
    p.change({engine:key,model:favorite ?? saved?.model ?? null,effort:saved?.effort ?? null})
    if (favorite) {close()}
    else { setLimit(50); showOlder(false) }
  }
  const selectEffort = (v: string) => p.change({engine,model,effort:v})
  const favorites = prefs?.favorites.filter(f => isEngine(f.engine) && agents.includes(f.engine)
    && prefs.providers[f.engine + '::' + routeName(f.engine, f.model)] !== false) ?? []
  const settings = () => go('settings', {tab:'ai',agent:engine})
  return <Popover anchor={anchor} side="top" className="pk" label="Agent, model and reasoning" onClose={close}>
    {setup ? <div className="pk50-sheet">
      {setup === '*' ? <div className="a50"><button type="button" className="a50__back" data-act="a50-back" onClick={() => show(undefined)}><Icon name="arrow-left"/>Agents</button>
        <div className="a50__h"><div><b>Sign in to one agent</b><small>One is enough to start. You can add the others later in Settings.</small></div></div>
        <div className="set-list a50__rows">{agents.filter(isEngine).map(key => <div key={key} className="set-row">
          <div className="set-row__l a50__who"><Brand name={key}/><span><b>{engines[key].name}</b><small>{methods[key]}</small></span></div>
          <div className="set-row__c"><button type="button" className="btn line sm" data-act="a50-open" data-id={key} onClick={() => show(key)}>Sign in</button></div></div>)}</div></div>
        : <Suspense fallback={<p className="pk-note">Loading…</p>}><Setup engine={setup} back={() => show(undefined)}/></Suspense>}
    </div> : <>
      {p.none && <Auth where="picker" open={() => show('*')}/>}
      {!!favorites.length && <div className="pk-favs"><span className="pk-favs__l">Favorites</span>{favorites.map((f,i) => {
        const key = f.engine
        if (!isEngine(key)) {return null}
        const title = (engine === key && list.find(m => m.id === f.model)?.displayName) || f.model
        const reason = prefs?.last_choices[key]?.effort
        return <button type="button" className="pk-fav" key={key + f.model} data-act="pk-fav" data-i={i} aria-pressed={key === engine && f.model === model}
          disabled={p.existing && key !== engine} data-tip={engines[key].name + ' · ' + title} onClick={() => start(key,f.model)}>
          <Brand name={key}/><b>{short(title)}</b>{reason && <span>{effortName(reason)}</span>}</button>
      })}</div>}
      <div className="pk-grid">
        <div className="pk-col pk-agents" role="group" aria-label="Agent">
          {agents.map(key => {
            if (!isEngine(key)) {return <div key={key} className="pk-agent" data-off="signin">
              <button type="button" className="pk-row" data-act="pk-agent" data-id={key} aria-pressed="false" disabled data-tip={unsupported}>
                <Brand name={marks[key]}/><span className="t"><b>{names[key]}</b><small>Unavailable</small></span></button>
            </div>}
            const status = p.available(key)
            const update = status?.canUpdate || status?.health === 'unsupported_version'
            return <div className="pk-agent" key={key} data-off={ready(status) ? undefined : update ? 'update' : 'signin'}>
              <button type="button" className="pk-row" data-act="pk-agent" data-id={key} aria-pressed={key === engine}
                disabled={p.status.loading || (p.existing && key !== engine)} onClick={() => start(key)}>
                <Brand name={key}/><span className="t"><b>{engines[key].name}</b>{update && <small>Update available</small>}</span></button>
              {update && <button type="button" className="pk-link" data-act="pk-state" data-id={key} onClick={() => show(key)}>Update</button>}
            </div>
          })}
        </div>
        <div className="pk-col pk-models" role="group" aria-label="Model" data-agent={engine} key={engine}
          onScroll={e => {
            const x = e.currentTarget
            if (limit < total && x.scrollTop + x.clientHeight > x.scrollHeight - 80) {setLimit(limit + 50)}
          }}>
          {Array.from(grouped, ([name, rows]) => <Fragment key={name}>
            <div className="pk-prov">{providerNames.get(name === 'codex' ? 'openai' : name) ?? (name === engine ? engines[engine].name : name)}</div>
            {rows.map(m => <button type="button" key={m.id} className="pk-row pk-model" data-act="pk-model" data-id={m.id} aria-pressed={m.id === model}
              onClick={() => p.change({engine,model:m.id,effort:effort && m.reasoning.includes(effort) ? effort : m.defaultReasoning || m.reasoning[0] || null})}>
              <span className="pk-ck" aria-hidden="true">{model === m.id && <Icon name="check"/>}</span>
              <span className="t"><b>{m.displayName || m.id}</b>{m.isDefault && <small>Default</small>}</span></button>)}</Fragment>)}
          {!grouped.size && <p className="pk-note">{p.error?.message ?? p.models.error?.message ?? (p.models.loading || p.status.loading ? 'Loading…' : 'No models available.')}</p>}
          {total > limit && <button type="button" className="pk-more" data-act="pk-more" onClick={() => setLimit(limit+50)}>{total-limit} older</button>}
          {excluded > 0 && total <= limit && <button type="button" className="pk-more" data-act="pk-more" onClick={() => {setLimit(limit + 50);showOlder(true)}}>{excluded} older</button>}
          {(!!hidden.size || !grouped.size) && <button type="button" className="pk-more pk-hidden" onClick={settings}>
            {hidden.size ? hidden.size + (hidden.size === 1 ? ' provider' : ' providers') + ' hidden · ' : ''}Settings</button>}
        </div>
        <div className="pk-col pk-effort">
          <div className="pk-eff__h"><span>Reasoning</span>{effort && <b>{effortName(effort)}</b>}</div>
          {efforts.length ? <>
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
            <p className="pk-note">{engines[engine].name} picks its own reasoning.<small>There is nothing to tune here.</small></p>}
        </div>
      </div>
      <div className="pk-foot"><span className="pk-sum">{[engines[engine].name, model && p.display, effort && effortName(effort)].filter(Boolean).join(' · ')}</span>
        <span className="pk-note2">{p.existing ? 'this chat' : 'default for new chats'}</span><kbd className="pk-esc">esc</kbd></div>
    </>}
  </Popover>
}
