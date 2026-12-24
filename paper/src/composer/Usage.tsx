import { memo, useLayoutEffect, useRef, useState } from 'react'
import { api, get, Icon, Popover, useData } from '../core'
import { ROWS, num, kfmt as short, pct as percent, level as severity, label as contextLabel, state as contextState, enter } from './reference.js'
import type { KbChatContextParts } from '../types'
import { useOpenChat } from '../chats/beside'

const names = {materials:'Passages from materials',wiki:'Wiki pages',web:'Web search results',skills:'Skills and instructions'}
const count = (n: number | null | undefined) => typeof n !== 'number' ? '—' : num.format(n)

export const Usage = memo(function Usage({ chatId }: { chatId:string }) {
  const [anchor, open] = useState<HTMLElement | null>(null)
  const [details, expand] = useState(false)
  const openChat = useOpenChat()
  const data = useData('chats:usage:' + chatId, async () => {
    const reply = await api.bbCapability?.({ op:'usage.get', chatId })
    if (reply?.kind !== 'usage') {throw new Error('Usage is unavailable.')}
    return reply.usage
  })
  const parts = useData(anchor ? 'chats:usage:' + chatId + ':parts' : null,
    () => get<KbChatContextParts>('/kb/chats/' + encodeURIComponent(chatId) + '/context-parts'))
  const measured = data.data?.context
  const used = measured?.usedTokens ?? 0, size = measured?.windowTokens ?? 0
  const usage = {used,window:size,last:data.data?.last ?? {}}
  const pct = size > 0 ? Math.min(100, percent(usage)) : 0
  const free = Math.max(0, size-used)
  const level = severity(pct)
  const label = size ? contextLabel(usage) : 'Context'
  const state = data.error?.message ?? (size ? contextState(usage) : 'Context size not reported')
  const pop = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => { if (anchor) {enter(pop.current)} }, [anchor])
  const track = (cls: string) => <span className={cls}><i data-k="chat" style={{width:pct + '%'}}/></span>
  return <>
    <button type="button" className="cx-edge" data-act="usage" aria-expanded={!!anchor} data-level={level} aria-label={label} aria-haspopup="dialog"
      onClick={e => {expand(false); open(anchor ? null : e.currentTarget)}}>{track('cx-edge__t')}</button>
    {anchor && <Popover className="usw cxw cxw--edge" anchor={anchor} side="top" align="end" label="Context" onClose={() => open(null)}>
      <div ref={pop} className="us cx-pop" data-style="edge" data-level={level}>
        <div className="cx-pop__h"><b>Context</b><span>{state}</span></div>
        {measured && <div className="cx-big" role="img" aria-label={label}>{track('cx-big__t')}
          <span className="cx-big__s"><span>0</span><span>{short(size)} tokens</span></span></div>}
        <ul className="cx-legend">
          {measured && <li data-k="chat"><i/><span>This chat</span><b>{short(used)}</b></li>}
          {parts.data?.parts.map(p => <li key={p.kind} data-k={p.kind === 'web' ? 'tools' : p.kind}>
            <i/><span>{names[p.kind]}</span><b>{short(p.characters)} chars</b></li>)}
          {measured && <li data-k="free"><i/><span>Free</span><b>{short(free)}</b></li>}
        </ul>
        {pct >= 80 && <p className="us__warn">Start fresh and keep this chat. <button type="button" data-act="new-chat"
          onClick={() => {open(null);openChat()}}>New chat</button></p>}
        <button type="button" className="us__more" data-act="usage-more" aria-expanded={details} onClick={() => expand(!details)}>
          {details ? 'Hide details' : 'Details'}<Icon name="chevron-down"/></button>
        <div className="us__fold" data-open={details}><div><table><thead><tr><th>Tokens</th><th>This chat</th><th>Last answer</th></tr></thead>
          <tbody>{ROWS.map(([key,name]) => <tr key={key}><td>{name}</td>
            {[data.data?.total, data.data?.last].map((counts,i) =>
              <td key={i} className={typeof counts?.[key] !== 'number' ? 'nr' : undefined}>{count(counts?.[key])}</td>)}</tr>)}</tbody></table>
          <p className="us__note">A dash means the agent did not report this count.</p>
        </div></div>
      </div>
    </Popover>}
  </>
})
