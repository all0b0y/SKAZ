import { PinActions } from './reference'
import { useEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { formatDate, get, Icon, invalidate, Popover, report, send, toast, useData } from '../core'
import type { KbChatWebSearch } from '../types'
import { chatPath, chatRequest } from './model'

export function Queue({ id, idle }: { id: string; idle: boolean }) {
  const { data: queue, reload } = useData('chats:queue:' + id, async () => {
    const reply = await chatRequest({ op: 'queue', chatId: id })
    return reply.kind === 'queue' ? reply.items : []
  })
  const [expanded, setOpen] = useState<boolean>()
  const open = expanded ?? idle
  const [busy, setBusy] = useState(false)
  async function update(op: 'queueSend' | 'queueDelete', queuedId: string) {
    if (busy) {return}
    setBusy(true)
    try {
      await chatRequest({ op, chatId: id, queuedId })
      if (op === 'queueSend') {invalidate('chats')}
      else {reload()}
    } catch (error) { report(error) } finally { setBusy(false) }
  }
  if (!queue?.length) {return null}
  return <div className="qu" data-open={open}>
    <button type="button" className="qu__head" aria-expanded={open} onClick={() => setOpen(!open)}>
      <span className="qu__n">{queue.length}</span><span>Queued</span>
      <span className="qu__peek">{queue[0]?.text}</span><Icon name="chevron-down" className="chev" />
    </button>
    <div className="qu__fold"><div><ol>{queue.map((item, index) => <li className="qu__row" key={item.id}>
      <span className="ix tnum">{index + 1}</span><span className="tx">{item.text}</span>
      <button type="button" className="ib sm" data-tip="Send now" aria-label="Send now" disabled={busy || !open}
        onClick={() => void update('queueSend', item.id)}><Icon name="arrow-up" /></button>
      <button type="button" className="ib sm" data-tip="Remove" aria-label="Remove" disabled={busy || !open}
        onClick={() => void update('queueDelete', item.id)}><Icon name="x" /></button>
    </li>)}</ol></div></div>
  </div>
}

export function WebGrant({ id }: { id: string }) {
  const path = chatPath(id) + '/web-search'
  const { data } = useData('chats:web:' + id, () => get<KbChatWebSearch>(path))
  const [anchor, setAnchor] = useState<HTMLElement>()
  async function stop() {
    await send('DELETE', path)
    setAnchor(undefined)
    invalidate('chats:web:' + id)
    invalidate('focus:' + id)
    toast('Web search will ask again in this chat')
  }
  if (!data?.allowed) {return null}
  const since = data.granted_at ? ' since ' + formatDate(new Date(data.granted_at)) : ''
  return <>
    <span className="dot-sep">·</span><button type="button" className="wb53" aria-haspopup="dialog"
      aria-label={'Web search allowed in this chat' + since} onClick={e => setAnchor(e.currentTarget)}>
      <i aria-hidden="true" />Web allowed
    </button>
    {anchor && <Popover className="wb53w" label="Web search in this chat" anchor={anchor} onClose={() => setAnchor(undefined)}>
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

export function Selection({ chatId, screen }: { chatId: string; screen: RefObject<HTMLDivElement> }) {
  const [pin, setPin] = useState<SelectionInfo>()
  const panel = useRef<HTMLDivElement>(null)
  useEffect(() => {
    function hide() { setPin(undefined) }
    function begin(event: PointerEvent) {
      if (!panel.current || !event.composedPath().includes(panel.current)) {hide()}
    }
    function select(e: MouseEvent) {
      if (panel.current && e.composedPath().includes(panel.current)) {return}
      if (e.buttons !== 0) {return hide()}
      const root = screen.current
      const selection = window.getSelection()
      const slice = selection?.rangeCount ? selection.getRangeAt(0).cloneContents() : undefined
      slice?.querySelectorAll('button,.kb-cite').forEach(button => button.remove())
      slice?.querySelectorAll('p,li,br,th,td,h1,h2,h3,h4,h5,h6').forEach(node => node.after(' '))
      const text = slice?.textContent?.replaceAll(/\s+/g, ' ').trim() ?? ''
      const md = selection?.anchorNode?.parentElement?.closest('.ch-col .kb-md')
      const messageId = md?.closest<HTMLElement>('.msg--asst')?.dataset.messageId
      if (!root || !selection?.rangeCount || !md || !messageId || !md.contains(selection.focusNode) || text.length < 4) {return hide()}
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
      const row = Array.from(screen.current?.querySelectorAll<HTMLElement>('.msg--asst') ?? []).find(el => el.dataset.messageId === id)
      if (!row) {return}
      row.scrollIntoView({ block: 'center' })
      const text = row.querySelector('.kb-md')
      text?.classList.add('flash')
      window.setTimeout(() => text?.classList.remove('flash'), 1400)
    }
    document.addEventListener('pointerdown', begin, true)
    document.addEventListener('mouseup', select)
    document.addEventListener('scroll', hide, true)
    window.addEventListener('paper:pin-show', show)
    return () => {
      document.removeEventListener('pointerdown', begin, true)
      document.removeEventListener('mouseup', select)
      document.removeEventListener('scroll', hide, true)
      window.removeEventListener('paper:pin-show', show)
    }
  }, [screen])
  if (!pin) {return null}
  function choose(ask?: 'explain' | 'where') {
    window.getSelection()?.removeAllRanges()
    setPin(undefined)
    window.dispatchEvent(new CustomEvent('paper:pin', { detail: { ...pin, ask, chatId } }))
  }
  return <div ref={panel} className="selpop" role="toolbar" aria-label="Selection" style={{ left: pin.left, top: pin.top }}>
    <PinActions choose={choose} />
  </div>
}
