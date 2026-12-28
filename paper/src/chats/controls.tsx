import { PinActions } from './reference'
import { AnimalLoader } from '../shared/AnimalLoader'
import { useEffect, useId, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { formatDate, get, Icon, invalidate, Popover, report, send, toast, useData } from '../core'
import type { KbChatWebSearch } from '../types'
import { ru } from './workLabels'
import { capability, chatPath, chatRequest } from './model'

export function Queue({ id, idle, compacting = false }: { id: string; idle: boolean; compacting?: boolean }) {
  const { data: queue, reload, error, loading } = useData('chats:queue:' + id, async () => {
    const reply = await chatRequest({ op: 'queue', chatId: id })
    if (reply.kind !== 'queue') {throw new Error('Could not verify the message queue.')}
    return reply.items
  })
  const [expanded, setOpen] = useState<boolean>()
  const open = expanded ?? idle
  const [busy, setBusy] = useState(false)
  const [held, setHeld] = useState<string>()
  const [failure, setFailure] = useState<string>()
  async function update(op: 'queueSend' | 'queueDelete', queuedId: string) {
    if (busy || error || loading) {return}
    setBusy(true)
    setFailure(undefined)
    try {
      const receipt = await chatRequest({ op, chatId: id, queuedId })
      if (receipt.kind !== 'done' || (op === 'queueSend' && !receipt.delivery)) {
        throw new Error('Queue change unconfirmed. Check the queue before trying again.')
      }
      if (op === 'queueSend') {
        setHeld(receipt.delivery === 'queued' ? queuedId : undefined)
        if (receipt.delivery === 'sent') {toast('Message sent', 'ok')}
        invalidate('chats')
      } else {reload()}
    } catch (error_) {
      setFailure(error_ instanceof Error ? error_.message : 'Could not update the queue.')
      reload()
    } finally { setBusy(false) }
  }
  const retry = <button type="button" className="btn line sm" disabled={loading || busy}
    onClick={() => {setFailure(undefined); reload()}}>Retry</button>
  const warning = (error || failure) && <div role="alert" className="t-meta">{error?.message ?? failure} {retry}</div>
  if (error || !queue?.length) {return warning || (loading && !queue
    ? <div className="t-meta" role="status"><AnimalLoader size="icon"/> Loading queue…</div> : null)}
  return <div className="qu" data-open={open}>
    {warning}
    {held && queue.some(item => item.id === held) && <div className="t-meta" role="status">Still queued. Waiting to send.</div>}
    <button type="button" className="qu__head" aria-expanded={open} onClick={() => setOpen(!open)}>
      <span className="qu__n">{queue.length}</span><span>{compacting ? 'After compacting' : 'Queued'}</span>
      <span className="qu__peek">{queue[0]?.text}</span><Icon name="chevron-down" className="chev" />
    </button>
    <div className="qu__fold"><div><ol>{queue.map((item, index) => <li className="qu__row" key={item.id}>
      <span className="ix tnum">{index + 1}</span><span className="tx">{item.text}</span>
      <button type="button" className="ib sm" data-tip="Send now" aria-label="Send now" disabled={busy || loading || !open || compacting}
        onClick={() => void update('queueSend', item.id)}><Icon name="arrow-up" /></button>
      <button type="button" className="ib sm" data-tip="Remove" aria-label="Remove" disabled={busy || loading || !open}
        onClick={() => void update('queueDelete', item.id)}><Icon name="x" /></button>
    </li>)}</ol></div></div>
  </div>
}

export function WebGrant({ id }: { id: string }) {
  return <ChatGrants key={id} id={id}/>
}

function ChatGrants({ id }: { id: string }) {
  const view = useId()
  const russian = ru()
  const title = russian ? 'Разрешения инструментов в этом чате' : 'Tool permissions in this chat'
  // Focus can revoke Web independently. One invalidation refreshes both indicators.
  const key = 'chats:web:' + id + ':'
  const grants = useData(key + 'toolGrants:' + view, async () => {
    const response = await capability({ op:'toolGrants.list', chatId:id })
    if (response.kind !== 'toolGrants') {throw new Error('Could not check tool permissions.')}
    return response
  })
  const count = (grants.data?.nativeCount ?? 0) + (grants.data?.productCount ?? 0)
  const path = chatPath(id) + '/web-search'
  const web = useData(key + view, () => get<KbChatWebSearch>(path))
  const {data} = web
  const [tools,setTools] = useState<HTMLElement>()
  const [busy,setBusy] = useState(false)
  const [failure,setFailure] = useState(false)
  function refresh() {
    invalidate(key)
    invalidate('focus:' + id)
  }
  async function clear() {
    if (busy) {return}
    setBusy(true)
    setFailure(false)
    try {
      const response = await capability({op:'toolGrants.clear',chatId:id})
      if (response.kind !== 'ok') {throw new Error('Reset unconfirmed.')}
      setTools(undefined)
      toast(russian ? 'В этом чате инструменты снова будут запрашивать разрешение' : 'Tools will ask again in this chat')
    } catch {setFailure(true)} finally {refresh(); setBusy(false)}
  }
  const [anchor, setAnchor] = useState<HTMLElement>()
  async function stop() {
    await send('DELETE', path)
    setAnchor(undefined)
    refresh()
    toast('Web search will ask again in this chat')
  }
  const since = data?.granted_at ? ' since ' + formatDate(new Date(data.granted_at)) : ''
  return <>
    <button type="button" className="chat-grants" title={title} aria-label={title} aria-haspopup="dialog"
      hidden={!count && !grants.error && !web.error && !tools}
      aria-expanded={!!tools} onClick={event => {setTools(event.currentTarget); grants.reload(); web.reload()}}>
      <Icon name="shield-check"/>{grants.error || web.error ? '!' : count || null}
    </button>
    {tools && <Popover className="wb53w chat-grants-pop" label={title} anchor={tools} onClose={() => setTools(undefined)}>
      <div className="wb53-pop">
        <b>{title}</b>
        {grants.data && !grants.error && <p>{russian ? 'Запросы агента' : 'Agent requests'} · {grants.data.nativeCount}<br/>
          {russian ? 'Операции SKAZ' : 'SKAZ operations'} · {grants.data.productCount}</p>}
        {data?.allowed && !web.error && <p>{russian ? 'Веб-поиск разрешён' : 'Web search allowed'}</p>}
        <p className="m">{russian ? 'Сбросить все разрешения инструментов, включая веб-поиск, только в этом чате.'
          : 'Reset all tool permissions, including web search, in this chat only.'}</p>
        {failure && <p role="alert">{russian ? 'Не удалось сбросить разрешения. Повторите попытку.' : 'Could not reset permissions. Try again.'}</p>}
        {(grants.error || web.error) && <p role="alert">{russian ? 'Не удалось проверить разрешения.' : 'Could not check permissions.'}
          <button className="btn ghost sm" type="button" onClick={refresh}>{russian ? 'Повторить' : 'Retry'}</button></p>}
        <div className="wb53-pop__a"><button type="button" className="btn ghost sm s51-danger"
          disabled={busy || (!failure && !grants.error && !web.error && !count && !data?.allowed)}
          onClick={() => void clear()}>{russian ? 'Спрашивать снова' : 'Ask again'}</button></div>
      </div>
    </Popover>}
    {data?.allowed && <button type="button" className="wb53" aria-haspopup="dialog"
      aria-label={'Web search allowed in this chat' + since} onClick={e => setAnchor(e.currentTarget)}>
      <Icon name="globe" />Web allowed
    </button>}
    {anchor && data?.allowed && <Popover className="wb53w" label="Web search in this chat" anchor={anchor} onClose={() => setAnchor(undefined)}>
      <div className="wb53-pop">
        <b>Web search · allowed in this chat</b>
        <p>The agent searches without asking{since}. Each query still shows in the steps.</p>
        <p className="m">Other chats and wiki jobs still ask.</p>
        <div className="wb53-pop__a"><button type="button" className="btn ghost sm s51-danger" onClick={() => void stop().catch(report)}>Stop allowing</button></div>
      </div>
    </Popover>}
  </>
}

type SelectionInfo = {
  index: number; text: string; messageId: string; left: number; top: number
  cite?: { kind: 'material' | 'wiki'; id: string; seg?: string }
}

export function showQuote(screen: RefObject<HTMLDivElement>, id: string) {
  const row = Array.from(screen.current?.querySelectorAll<HTMLElement>('.msg--asst') ?? []).find(el => el.dataset.messageId === id)
  if (!row) {return false}
  row.scrollIntoView({ block: 'center' })
  const text = row.querySelector('.kb-md')
  text?.classList.add('flash')
  window.setTimeout(() => text?.classList.remove('flash'), 1400)
  return true
}

export function Selection({ chatId, screen, readOnly, onSeek }: {
  chatId: string; screen: RefObject<HTMLDivElement>; readOnly?: boolean; onSeek?: (messageId: string) => void
}) {
  const [pin, setPin] = useState<SelectionInfo>()
  const panel = useRef<HTMLDivElement>(null)
  useEffect(() => {
    function hide() { setPin(undefined) }
    function begin(event: PointerEvent) {
      if (!panel.current || !event.composedPath().includes(panel.current)) {hide()}
    }
    function collapsed() {
      if (window.getSelection()?.isCollapsed) {hide()}
    }
    function select(e: MouseEvent | KeyboardEvent) {
      if (panel.current && e.composedPath().includes(panel.current)) {return}
      if ('buttons' in e && e.buttons !== 0) {return hide()}
      const root = screen.current
      const selection = window.getSelection()
      const slice = selection?.rangeCount ? selection.getRangeAt(0).cloneContents() : undefined
      slice?.querySelectorAll('button,.kb-cite').forEach(button => button.remove())
      slice?.querySelectorAll('p,li,br,th,td,h1,h2,h3,h4,h5,h6').forEach(node => node.after(' '))
      const text = slice?.textContent?.replaceAll(/\s+/g, ' ').trim() ?? ''
      const md = selection?.anchorNode?.parentElement?.closest('.ch-col .kb-md')
      const messageId = md?.closest<HTMLElement>('.msg--asst')?.dataset.messageId
      if (!root || !selection?.rangeCount || !md || !root.contains(md) || !messageId || !md.contains(selection.focusNode) || text.length < 4) {return hide()}
      const range = selection.getRangeAt(0)
      const backwards = selection.anchorNode === range.endContainer && selection.anchorOffset === range.endOffset
      const rect = range.getBoundingClientRect()
      const bounds = root.getBoundingClientRect()
      const scale = bounds.width / root.offsetWidth || 1
      // Only the local Where from? shortcut uses DOM hints. The agent gets no source ids.
      const paragraph = range.startContainer.parentElement?.closest('p,li,td,th') ?? md
      const source = [...paragraph.querySelectorAll<HTMLElement>('.kb-cite[data-material], .kb-cite[data-page]')]
        .find(node => range.comparePoint(node, 0) >= 0)
      const index = Number(md.closest<HTMLElement>('.turn')?.dataset.i)
      setPin({ index, text, messageId, left: Math.max(12, Math.min((rect.left + rect.width / 2 - bounds.left) / scale - 160, root.offsetWidth - 350)),
        top: backwards ? Math.min(root.offsetHeight - 42, (rect.bottom - bounds.top) / scale + 8)
          : Math.max(64, (rect.top - bounds.top) / scale - 46),
        cite: source?.dataset.page ? { kind: 'wiki', id: source.dataset.page, seg: source.dataset.blockId }
          : source?.dataset.material ? { kind: 'material', id: source.dataset.material, seg: source.dataset.seg } : undefined })
    }
    function show(event: WindowEventMap['paper:pin-show']) {
      const id = event.detail.messageId
      if (!id) {toast('This quoted answer is unavailable.'); return}
      if (onSeek) {onSeek(id)}
      else if (!showQuote(screen, id)) {toast('This quoted answer is unavailable.')}
    }
    if (!readOnly) {
      document.addEventListener('pointerdown', begin, true)
      document.addEventListener('mouseup', select)
      document.addEventListener('keyup', select)
      document.addEventListener('selectionchange', collapsed)
      document.addEventListener('scroll', hide, true)
    }
    window.addEventListener('paper:pin-show', show)
    return () => {
      document.removeEventListener('pointerdown', begin, true)
      document.removeEventListener('mouseup', select)
      document.removeEventListener('keyup', select)
      document.removeEventListener('selectionchange', collapsed)
      document.removeEventListener('scroll', hide, true)
      window.removeEventListener('paper:pin-show', show)
    }
  }, [screen, readOnly, onSeek])
  if (readOnly || !pin) {return null}
  function choose(ask?: 'explain' | 'where') {
    if (!pin) {return}
    window.getSelection()?.removeAllRanges()
    setPin(undefined)
    if (ask === 'where' && !pin.cite) {
      toast('There is no citation in this passage.')
      return
    }
    window.dispatchEvent(new CustomEvent('paper:pin', { detail: { ...pin, ask, chatId } }))
  }
  return <div ref={panel} className="selpop" role="toolbar" aria-label="Selection" style={{ left: pin.left, top: pin.top }}>
    <PinActions choose={choose} />
  </div>
}
