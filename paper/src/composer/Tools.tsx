import { Fragment, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { api, get, go, Icon, invalidate, Popover, report, send, useData } from '../core'
import { AnimalLoader } from '../shared/AnimalLoader'
import { chatCommands } from './commands'
import type { ChatCommand } from './commands'
import { KeyHint } from './KeyHint'
import { animateDetails, fitHeight } from './reference.js'
import type { BbSkill, KbExternalItem, KbToolsSettings } from '../types'

type Tool = Pick<BbSkill,'name'|'description'|'enabled'|'command'|'id'> & {
  key: string, origin: string, native?: BbSkill, item?: KbExternalItem, builtin?: boolean
}
interface Options { anchor: HTMLElement, chatId?: string, close: () => void, insert: (command: string) => void }

const canUse = (tool: Tool) => !!tool.command && tool.enabled !== false

function useTools(chatId?: string, commandsOnly = false) {
  const sources = useData(commandsOnly ? null : 'settings:skills', () => get<KbToolsSettings>('/kb/settings/tools'))
  const skills = useData(chatId ? 'settings:skills:bb:' + chatId : null, async () => {
    if (!chatId) {return []}
    const reply = await api.bbCapability?.({op:'skills.list',chatId})
    if (reply?.kind !== 'skills') {throw new Error('Agent skills are unavailable.')}
    return reply.skills
  })
  const rows = useMemo(() => {
    const result: Array<Tool> = []
    const settings = new Set<string>()
    for (const native of skills.data ?? []) {
      if (native.skazSetting && settings.has(native.skazSetting)) {continue}
      if (native.skazSetting) {settings.add(native.skazSetting)}
      const item = native.skazSetting ? sources.data?.skills.find(s => s.id === native.skazSetting) : undefined
      const builtin = !!native.skazSetting || native.scope === 'bb-builtin'
      const origin = native.skazSetting ? 'Built into SKAZ' : [native.scope,...native.providers].join(' · ')
      result.push({...native, key:'bb:' + native.id, native, origin, builtin, item, name:item?.name ?? native.name})
    }
    const add = (item: KbExternalItem) => {
      if (item.kind === 'skill' && settings.has(item.id)) {return}
      const title = item.alias || localStorage.getItem('paper.toolName.' + item.id) || item.name
      result.push({item, id:item.id,key:item.kind + ':' + item.id,name:title,enabled:item.active, builtin:item.built_in,
        origin:item.built_in ? 'Built into SKAZ' : item.publisher || item.recipient || item.name,
        description:item.description || item.tools?.[0]?.description || item.publisher || item.recipient ||
          (item.id === 'humanizer' ? 'Writes like a person. Used only in ordinary chat replies.' : item.name),
        command:null})
    }
    sources.data?.skills.forEach(add)
    sources.data?.mcp.forEach(add)
    return result
  }, [skills.data,sources.data])
  return { rows, loading:sources.loading || skills.loading, error:sources.error ?? skills.error }
}

export function Slash({ anchor, close, chatId, query, insert, field, own, run }: Options & {
  query: string, field: HTMLTextAreaElement, own: ReadonlyArray<ChatCommand>, run: (command: ChatCommand) => void
}) {
  const { rows, loading, error } = useTools(chatId, true)
  const typed = (command: string) => command.toLowerCase().startsWith('/' + query.toLowerCase())
  const skazCommands = chatCommands.filter(c => own.includes(c.command) && typed(c.command))
  const skills = rows.flatMap(r => canUse(r) && r.command && typed(r.command) && !chatCommands.some(c => c.command === r.command)
    ? [{command:r.command, key:r.key, note:r.name + ' · ' + r.description}] : [])
  const commands = [...skazCommands.map(c => ({command:c.command, take:() => run(c.command)})),
    ...skills.map(s => ({command:s.command, take:() => insert(s.command)}))]
  const [selected, set] = useState(0)
  const current = Math.min(selected, Math.max(0, commands.length-1))
  const list = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const event = (e: KeyboardEvent) => {
      if (e.isComposing || !['Enter','Tab','ArrowDown','ArrowUp'].includes(e.key)) {return}
      const chosen = commands[current]
      if (!chosen && !loading) {return}
      e.preventDefault()
      e.stopPropagation()
      if (!chosen) {return}
      if (e.key === 'Enter' || e.key === 'Tab') {chosen.take()}
      else {
        const i = (current + (e.key === 'ArrowDown' ? 1 : -1) + commands.length) % commands.length
        set(i)
        list.current?.querySelectorAll('button')[i]?.scrollIntoView({block:'nearest'})
      }
    }
    field.addEventListener('keydown', event)
    return () => field.removeEventListener('keydown', event)
  })
  const row = (command: string, i: number, icon: string, note: string) =>
    <button type="button" key={command + i} className={'mi' + (i === current ? ' is-hl' : '')} role="option" aria-selected={i === current}
      data-act="slash-pick" data-cmd={command} onMouseDown={e => e.preventDefault()} onClick={() => commands[i]?.take()}>
      <Icon name={icon}/><span className="t"><mark>/{query}</mark>{command.slice(query.length + 1)}
        <small>{note}</small></span>{i === current && <KeyHint label="Enter" decorative/>}</button>
  return <Popover anchor={anchor} side="top" className="slw" onClose={close}>
    <div ref={list} className="sl" role="listbox" aria-label="Commands and skills">
      {!!skazCommands.length && <div className="pop__sec">Commands</div>}
      {skazCommands.map((c,i) => row(c.command, i, c.icon, c.note))}
      {(!!skills.length || !skazCommands.length || loading || error) && <div className="pop__sec">Skills</div>}
      {skills.map((s,i) => row(s.command, skazCommands.length + i, 'wand-sparkles', s.note))}
      {!skills.length && (!skazCommands.length || loading || error) &&
        <div className="mi" aria-disabled="true"><span className="t">{error?.message ?? (loading
          ? <span role="status"><AnimalLoader size="icon"/> Loading…</span>
          : chatId ? query ? 'No command starts with that' : 'No commands for this agent. Find installed skills in Tools.' : 'Agent commands are available in an active chat.')}</span></div>}
    </div>
  </Popover>
}

export function Tools({ anchor, close, chatId, insert }: Options) {
  const [query, search] = useState('')
  const [selected, select] = useState(-1)
  const [opened, open] = useState('')
  const [pending, setPending] = useState<Tool | null>(null)
  const [limit, setLimit] = useState(40)
  const box = useRef<HTMLDivElement>(null)
  const {rows,loading,error} = useTools(chatId)
  // The refreshed catalog can reach React before the save promise's final
  // state update. Unlock keyboard and pointer together with the new checkmark.
  const saving = !!pending && rows.some(row => row.key === pending.key && row.enabled === pending.enabled)
  const result = rows.filter(r => [r.name,r.item?.name,r.item?.id,r.command,r.description,r.origin,...(r.item?.tools?.flatMap(t => [t.name,t.description]) ?? [])].join(' ')
    .toLowerCase().includes(query.trim().toLowerCase()))
  const list = result.slice(0,limit)
  const selectedRow = list[selected]
  const detail = rows.find(row => row.key === opened)
  const detailKey = detail?.key
  const mcp = detail?.item?.kind === 'mcp'
  const source = useData(chatId && detail?.native ? 'settings:skills:source:' + chatId + ':' + detail.id : null, async () => {
    if (!chatId || !detail?.native) {return undefined}
    const reply = await api.bbCapability?.({op:'skills.get', chatId, skillId:detail.id})
    if (reply?.kind !== 'skill') {throw new Error('The agent did not provide instructions.')}
    return reply.content
  })
  const toggle = async (item: Tool) => {
    if (saving || typeof item.enabled !== 'boolean') {return}
    setPending(item)
    try {
      if (item.native && chatId) {
        const response = await api.bbCapability?.({op:'skills.setEnabled', chatId, skillId:item.id, enabled:!item.enabled})
        if (response?.kind !== 'ok') {throw new Error('This skill is managed by the agent.')}
      } else if (item.item) {
        await send('PATCH','/kb/settings/tools/' + encodeURIComponent(item.id), {active: !item.enabled})
      }
      invalidate('settings:skills')
    } catch (error_) { report(error_) }
    finally { setPending(null) }
  }
  useLayoutEffect(() => {
    const el = box.current
    const active = el?.querySelector<HTMLElement>('[data-pane=' + (detailKey ? 'sheet' : 'list') + ']')
    if (!active || !el) {return}
    el.querySelectorAll<HTMLElement>('.s9__pane').forEach(p => {p.inert = p !== active})
    active.querySelector<HTMLElement>('input,button')?.focus({preventScroll:true})
    if (detailKey) {animateDetails(active)}
    const update = () => fitHeight(el,true)
    fitHeight(el,!!el.style.height)
    const observer = new ResizeObserver(update)
    observer.observe(active)
    return () => observer.disconnect()
  }, [detailKey])
  useLayoutEffect(() => {
    const line = box.current?.querySelector<HTMLElement>('.s9__hl')
    const row = box.current?.querySelector<HTMLElement>('.s9__row[aria-selected=true]')
    if (!line) {return}
    line.style.opacity = row ? '1' : '0'
    if (row) {
      line.style.height = row.offsetHeight + 'px'
      line.style.transform = 'translateY(' + row.offsetTop + 'px)'
      row.scrollIntoView({block:'nearest'})
    }
  }, [selected, query, rows])
  const sw = (row: Tool) => <button type="button" className="switch" role="switch" data-act="skill-toggle" data-id={row.id}
    aria-label={row.name} aria-checked={row.enabled === true} disabled={typeof row.enabled !== 'boolean' || saving}
    onClick={e => {e.stopPropagation(); void toggle(row)}}/>
  const setting = detail?.native?.skazSetting ?? detail?.item?.id
  const manage = () => {
    close()
    go('settings', {tab:'skills',tt:mcp ? 'mcp' : 'skills',
      row:setting ? setting === 'humanizer' ? setting : 'tool-' + setting : undefined})
  }
  return <Popover anchor={anchor} side="top" label="Tools" className="skw s9w" onClose={close}>
    <div ref={box} className="s9" data-view={detail ? 'sheet' : 'list'} onKeyDown={e => {
      if (e.nativeEvent.isComposing) {return}
      if (detail) {
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); open('') }
      } else if (list.length && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
        e.preventDefault()
        select(((selected < 0 && e.key === 'ArrowUp' ? 0 : selected) + (e.key === 'ArrowDown' ? 1 : -1) + list.length) % list.length)
      } else if (selectedRow && e.target === box.current?.querySelector('input')) {
        if (e.key === 'Enter') {e.preventDefault();open(selectedRow.key)}
      }
    }}>
      <div className="s9__track">
        <section className="s9__pane" data-pane="list" aria-label="Tools">
          <div className="s9__head"><label className="s9__q"><Icon name="search"/>
            <input data-role="s9-q" placeholder="Find a tool" aria-label="Find a tool" autoComplete="off" spellCheck={false}
              value={query} onChange={e => {search(e.target.value);select(0);setLimit(40)}}/></label>
            <button type="button" className="s9__man" onClick={manage}>Manage</button></div>
          <div className="s9__list" role="listbox" aria-label="Tools" onPointerLeave={() => {
            if (document.activeElement !== box.current?.querySelector('input')) {select(-1)}
          }} onScroll={e => {
            const node=e.currentTarget
            if (result.length > limit && node.scrollTop + node.clientHeight >= node.scrollHeight - 80) {setLimit(limit + 40)}
          }}>
            <span className="s9__hl" aria-hidden="true"/>
            <div data-role="s9-rows">{list.map((row,i) => {
              const connection = row.item?.kind === 'mcp'
              const count = row.item?.tools?.length ?? 0
              return <Fragment key={row.key}>
                {(!i || connection && list[i-1]?.item?.kind !== 'mcp') && <div className="s9__g">{connection ? 'Connections · MCP' : 'Skills'}</div>}
                <div className="s9__row" role="option" aria-selected={i === selected} data-act="s9-open" data-id={row.id}
                  data-on={row.enabled === true} onPointerMove={() => select(i)} onClick={() => open(row.key)}>
                  <span className="s9__t"><b>{row.name}{row.command && <code>{row.command}</code>}</b>
                    <small>{connection ? count + (count === 1 ? ' tool · ' : ' tools · ') : row.origin + ' · '}{row.description}</small></span>
                  {sw(row)}<span className="s9__chev" aria-hidden="true"><Icon name="chevron-right"/></span>
                </div>
              </Fragment>
            })}
            {error && <p className="s9__none" role="alert">{error.message}</p>}
            {!list.length && !error && <p className="s9__none">{loading
              ? <span role="status"><AnimalLoader size="inline"/> Loading…</span> : 'No tool matches «' + query + '»'}</p>}</div>
          </div>
          <div className="s9__foot"><span><KeyHint label="Arrow up"/><KeyHint label="Arrow down"/> choose</span>
            <span><KeyHint label="Enter"/> open</span><span><kbd>Space</kbd> on a switch</span></div>
        </section>
        <section className="s9__pane" data-pane="sheet" aria-label="Skill details" data-role="s9-sheet">
          {detail && <div className="s9s">
            <div className="s9s__top"><button type="button" className="ib sm" data-act="s9-back" aria-label={mcp ? 'Back to tools' : 'Back to skills'}
              onClick={() => open('')}><Icon name="arrow-left"/></button><b>{detail.name}</b><span className="sp"/>
              {(mcp || detail.builtin) && <span className="st">{mcp ? 'MCP' : 'Built in'}</span>}</div>
            <p className="s9s__d">{detail.description}</p>
            <dl className="s9s__grid">
              {detail.command && <><dt>Command</dt><dd><code>{detail.command}</code></dd></>}
              <dt>Status</dt><dd>{sw(detail)}<span data-role="s9-state">{typeof detail.enabled !== 'boolean' ? 'Not reported by the agent' :
                mcp ? detail.enabled ? 'Active · actions follow chat permissions' : 'Inactive' :
                (detail.enabled ? 'On' : 'Off') + ' · current and new chats, from the next request'}</span></dd>
              {mcp ? <><dt>Server</dt><dd>{detail.item?.name} · {detail.id}</dd><dt>Runs</dt><dd><code>{detail.item?.recipient}</code></dd><dt>Tools</dt>
                <dd style={{flexWrap:'wrap'}}>{detail.item?.tools?.map(t => <code key={t.name} title={t.description}>{t.name}</code>)}</dd></>
                : <><dt>Comes from</dt><dd>{detail.origin}</dd>
                  <dt>Use</dt><dd>{detail.command ? 'Insert this command in your question' : setting === 'humanizer' ?
                    'Built-in style for ordinary replies' : detail.native ? 'No command for this agent' : 'The agent can read enabled instructions by name'}</dd></>}
            </dl>
            {!!detail.native && <div className="s9s__src"><span>SKILL.md</span><pre>{source.error?.message ?? source.data ??
              <span role="status"><AnimalLoader size="icon"/> Loading…</span>}</pre></div>}
            <div className="s9s__foot">{setting ? <button type="button" className="btn ghost sm" onClick={manage}>Edit in Settings</button> :
              <small>Read-only in SKAZ · managed by {detail.origin}</small>}<span className="sp"/>
              {detail.command && <button type="button" className="btn fill sm" data-act="skill-use" data-cmd={detail.command}
                disabled={saving || !canUse(detail)} onClick={() => detail.command && insert(detail.command)}>Use {detail.command}</button>}</div>
          </div>}
        </section>
      </div>
    </div>
  </Popover>
}
