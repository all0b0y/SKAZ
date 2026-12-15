import { useRef, useState } from 'react'
import { get, Icon, invalidate, Popover, report, send, toast, useData } from '../core'
import type { KbChatSearchRules, KbChatSearchRulesUpdate, KbFocus, KbSearchSettings, KbSourceRef, KbWebRules } from '../types'
import { plural } from '../reference/core'
import { useSuggestions } from './references'

import { modes, modeOrder, webModes, timeWindows as windows } from './paper'
export type Mode = keyof typeof modes
type Focus = Required<KbFocus> & { web?: KbWebRules | null }
const empty: Focus = { mode: 'library', sources: [], excluded: [], web_mode: 'ask', time_window: 'any', sources_only: false }
function rules(f: Focus): KbChatSearchRulesUpdate {
  return { mode: f.mode, web_mode: f.web_mode, time_window: f.time_window, sources_only: f.sources_only,
    sources: f.sources.map(r => r.id), excluded: f.excluded.map(r => r.id), web: f.web }
}

function allow(mode: Mode, kind: KbSourceRef['kind']) {
  return mode === 'library' || (mode === 'materials' && kind !== 'page') || (mode === 'wiki' && kind === 'page')
}

export function useFocus(id?: string, folder?: KbSourceRef) {
  const path = '/kb/chats/' + encodeURIComponent(id || '') + '/search-rules'
  const global = useData(id ? null : 'settings:search', () => get<KbSearchSettings>('/kb/settings/search'))
  const local = useData(id ? 'focus:' + id : null, () => get<KbChatSearchRules>(path))
  const [custom, change] = useState<Partial<Focus>>()
  const [saving, setSaving] = useState(false)
  const pending = useRef(Promise.resolve())
  const settings = global.data ?? local.data?.settings
  const base = local.data ?? settings?.focus
  const chosen: Partial<Focus> | undefined = !id && folder
    ? { mode: 'materials', sources: [folder], sources_only: true, excluded: [] }
    : undefined
  const focus: Focus = { ...empty, ...base, web: local.data?.web, ...chosen, ...custom }
  const sources = focus.sources_only ? focus.sources : []
  const label = focus.mode === 'agent' ? 'No library' : sources.length
    ? (sources[0]?.title || '1 source') + (sources.length > 1 ? ' +' + (sources.length - 1) : '')
    : modes[focus.mode].label
  function save(changes: Partial<Focus>) {
    if (id && !local.data) {
      local.reload()
      return toast('Loading this chat’s focus…')
    }
    const next = { ...focus, ...changes }
    if (!id) {
      change(previous => ({...previous,...changes}))
      return
    }
    change(next)
    setSaving(true)
    const write: Promise<void> = pending.current.then(async () => {
      // The backend treats web_mode as an explicit grant change. A source
      // or date edit must preserve the separate grant on a bound chat.
      const body = rules(next)
      if (changes.web_mode === undefined) {delete body.web_mode}
      const result = await send<KbChatSearchRules>('PUT', path, body)
      if (pending.current === write) {
        change({ ...empty, ...result })
        invalidate('focus:' + id)
        invalidate('chats:web:' + id)
      }
    }).catch((error: unknown) => {
      if (pending.current === write) {change(undefined)}
      report(error)
    }).finally(() => { if (pending.current === write) {setSaving(false)} })
    pending.current = write
  }
  const mode = (value: Mode, home = false) => {
    const keep = sources.filter(r => allow(value, r.kind) && (!home || value === 'library'))
    save({ mode: value, sources: keep, sources_only: !!keep.length })
  }
  const defaults = async () => {
    const { mode, web_mode, time_window, sources_only, sources, excluded } = focus
    await send('PUT', '/kb/settings/search', {never,focus: { mode, web_mode, time_window, sources_only, sources, excluded }})
    invalidate('settings:search')
    toast('New chats will start with this focus', 'ok')
  }
  const never = Array.from(new Set([...(settings?.never ?? []), ...(focus.web?.never ?? [])]))
  async function block(value: string) {
    const site = value.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/$/, '')
    if (!site || !/^[\p{L}\d.-]+\.[\p{L}\d-]+$/u.test(site)) {throw new Error('Enter a website domain.')}
    if (never.includes(site)) {return}
    save({web: {...(focus.web ?? { only: settings?.only, only_on: settings?.only_on, prefer: settings?.prefer }),
      never: [...(focus.web?.never ?? []), site]}})
  }
  return { focus, mode, label, sources, save, never, defaults, block, saving,
    loading: id ? local.loading : global.loading,
    ready: !!(id ? local.data : global.data), error: local.error ?? global.error,
    reload: id ? local.reload : global.reload, rules: rules(focus) }
}

function Dots({ m, w }: {m: number, w: number}) {
  const count = Math.min(50, m + w)
  const materials = count < 50 ? m : Math.round(m / (m + w) * count)
  return count ? <span className="fp-dots">{Array.from({ length: count }, (_, i) =>
    <i key={i} data-k={i < materials ? 'm' : 'w'}/>)}</span> : <span className="fp-dots fp-dots--none"><i/></span>
}

export function FocusPanel({ anchor, close, state }: { anchor: HTMLElement, close: () => void, state: ReturnType<typeof useFocus> }) {
  const [query, search] = useState('')
  const [site, setSite] = useState<string>()
  const { focus: f, sources, mode, save, never } = state
  const folders = useData('folders:totals', () => get<Record<string, number>>('/kb/folders/totals'))
  const pages = useData('wiki:counts', () => get<Record<string, number>>('/kb/wiki/catalog/counts'))
  const m = folders.data?.materials ?? 0, w = Object.values(pages.data ?? {}).reduce((a,b) => a+b, 0)
  const counts = { library: plural(m+w,'item','items'), materials: plural(m,'material','materials'), wiki: plural(w,'page','pages'), agent: 'Web only' }
  const matches = useSuggestions(query.trim() && f.mode !== 'agent' ? query : null)
  const list = matches.items.filter(item => item.type !== 'chat' && item.type !== 'study'
    && allow(f.mode, item.type === 'wiki' ? 'page' : item.type) && !sources.some(r => r.id === item.id)).slice(0,5)
  const add = (item: typeof list[number]) => {
    if (sources.length >= 30) {return toast('Choose up to 30 places.')}
    const kind = item.type === 'material' || item.type === 'folder' ? item.type : 'page'
    save({ sources: [...sources, { id: item.id, kind, title: item.title }], sources_only: true,
      excluded: f.excluded.filter(x => x.id !== item.id) })
    search('')
  }
  return <Popover anchor={anchor} side="top" className="fpw" label="Focus" onClose={close}>
    <div className="fp">
      <div className="fp-head"><div><b>Focus</b><small>What this chat answers from</small></div>
        <button type="button" className="btn ghost sm" data-act="focus-reset" onClick={() => { save({...empty, web: null}); search('') }}>Reset</button></div>
      {state.error && <button type="button" className="mi" onClick={state.reload}>{state.error.message} · Retry</button>}
      <div className="fp-modes" role="radiogroup" aria-label="Answer from">{modeOrder.map(value =>
        <button type="button" key={value} className="fp-mode" role="radio" data-act="focus-mode" data-v={value} aria-checked={f.mode === value}
          onClick={() => { mode(value); search('') }}>
          <Dots m={['library','materials'].includes(value) ? m : 0} w={['library','wiki'].includes(value) ? w : 0}/>
          <span className="fp-mode__l"><Icon name={modes[value].icon}/>{modes[value].label}</span>
          <small>{value !== 'agent' && (!pages.data || !folders.data) ? '…' : counts[value]}</small></button>)}</div>
      {f.mode === 'agent' ? <p className="fp-agent"><Icon name="shield-check"/>Nothing from your library is sent in this chat. Answers come from the agent and the web, without citations to your materials.</p> :
        <section className="fp-sec">
          <div className="fp-h">Only these<small>{sources.length ? 'Answers cite only ' + sources.length + (sources.length === 1 ? ' place' : ' places') + ' below' : 'Empty — everything in the ' + modes[f.mode].word}</small></div>
          {!!sources.length && <div className="fp-chips">{sources.map(item => <span className="fp-chip" key={item.id}>
            <Icon name={item.kind === 'folder' ? 'folder-open' : item.kind === 'page' ? 'book-open' : 'file-text'}/>{item.title || item.id}
            <button type="button" data-act="focus-del" data-id={item.id} aria-label={'Remove ' + (item.title || item.id)}
              onClick={() => save({sources: sources.filter(s => s.id !== item.id), sources_only: sources.length > 1})}><Icon name="x"/></button></span>)}</div>}
          <label className="fp-add"><Icon name="plus"/><input type="text" placeholder="Add a folder, material or page" aria-label="Add to focus" value={query} maxLength={200}
            onChange={e => search(e.target.value)} onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing && list[0]) {add(list[0])} }}/></label>
          {!!list.length && <div className="fp-res">{list.map(item =>
            <button type="button" key={item.id} className="mi" data-act="focus-add" data-id={item.id} onClick={() => add(item)}>
              <Icon name={item.icon}/><span className="t">{item.title}<small>{item.sub}</small></span></button>)}</div>}
          {matches.error && <small role="alert">{matches.error.message}</small>}
        </section>}
      <section className="fp-sec fp-web">
        <div className="fp-h">Web search<small>{f.web_mode === 'off' ? 'Never in this chat' : f.web_mode === 'allow' ? 'Allowed without asking' : 'You decide each time'}</small></div>
        <div className="fp-row"><div className="seg" role="group" aria-label="Web search">{webModes.map(([v,l]) =>
          <button type="button" data-act="focus-web" key={v} data-v={v} aria-pressed={v === f.web_mode} onClick={() => save({web_mode:v})}>{l}</button>)}</div>
          {f.web_mode !== 'off' && <div className="seg" role="group" aria-label="Time window">{windows.map(([v,l]) =>
            <button type="button" data-act="focus-time" key={v} data-v={v} aria-pressed={v === f.time_window} onClick={() => save({time_window:v})}>{l}</button>)}</div>}</div>
        {f.web_mode !== 'off' && <div className="fp-never"><Icon name="circle-x"/><span>Never</span>
          {never.map(domain => <span className="fp-site" key={domain}>{domain}</span>)}
          {site === undefined ? <button type="button" className="fp-site fp-site--add" aria-label="Block a website" onClick={() => setSite('')}><Icon name="plus"/></button>
            : <form onSubmit={e => { e.preventDefault(); void state.block(site).then(() => setSite(undefined)).catch(report) }}>
              <input autoFocus className="fp-site" aria-label="Domain" value={site} placeholder="example.com" maxLength={253} onChange={e => setSite(e.target.value)}/>
              <button type="submit" className="fp-site" aria-label="Add website"><Icon name="check"/></button></form>}
        </div>}
      </section>
      <div className="fp-foot"><span>Starts from Settings → Search</span><span className="sp"/>
        <button type="button" className="btn ghost sm" data-act="focus-default" disabled={!state.ready || state.saving} onClick={() => void state.defaults().catch(report)}>Use for new chats</button>
        <button type="button" className="btn fill sm" data-act="pop-close" onClick={close}>Done</button></div>
    </div>
  </Popover>
}
