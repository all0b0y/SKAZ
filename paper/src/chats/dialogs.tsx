import { useEffect, useRef, useState } from 'react'
import { AnimalLoader } from '../shared/AnimalLoader'
import { api, Aside, Dialog, get, go, Icon, invalidate, openReader, RenameBar, report, send, toast, useData } from '../core'
import type { KbChatExport, KbChatSearchRules, KbCitation, KbMessagePart, KbQuote, KbRef } from '../types'
import { archiveConversation, chatPath, chatRequest, copy, deleteArchivedConversation, exportConversation, position, quotesOf } from './model'
import type { Conversation, Entry } from './model'
import { citationList } from './answer'
import { studyRoute } from '../study/route'
import { dropDraft } from '../composer/drafts'
import { FileChip } from '../composer/FileChip'
import { FileName } from '../composer/FileName'
import { fileName, isChatFile } from '../composer/files'
import { exportedCanvasText } from './canvas/state'
import { CanvasSyncError, savedCanvasChanges } from './canvas/preferences'

function discard(ids: Array<string>) {
  for (const id of ids) {void dropDraft(id)?.catch(report)}
  window.dispatchEvent(new CustomEvent('paper:chats-removed', { detail: ids }))
}

function deletionFailed(row: Entry, error: unknown, prefix = '') {
  const reason = error instanceof Error ? error.message : 'Deletion stopped.'
  const moved = row.archived ? '' : 'Moved to Archive. '
  toast(prefix + moved + 'Couldn’t delete it: ' + reason, 'error', {
    label: 'Try again',
    // The original dialog has closed. Retry only this archived chat, never the batch.
    onClick: async () => {
      try {
        discard(await deleteArchivedConversation(row))
      } catch (error_) {
        deletionFailed(row, error_)
      } finally {invalidate('chats')}
    },
  })
}

export function ChangeDialog({ kind, rows, onClose, onRemoved }: {
  kind: 'rename' | 'delete'; rows: Array<Entry>; onClose: () => void; onRemoved?: () => void
}) {
  const first = rows[0]
  const [busy, setBusy] = useState(false)
  if (!first || (kind === 'rename' && first.archived)) {return null}
  if (kind === 'rename') {return <RenameBar title="Chat title" value={first.title} maxLength={200} onClose={onClose} onSave={async name => {
    if (first.legacy) {await send('PATCH', chatPath(first.id), { title: name })}
    else {await chatRequest({ op: 'rename', chatId: first.id, title: name })}
    invalidate('chats')
  }} />}
  const itemName = rows.length > 1 ? rows.length + ' chats' : '«' + first.title + '»'
  async function submit() {
    if (busy || !first) {return}
    const removed: Array<string> = []
    let completed = 0
    let archived: Entry | undefined
    setBusy(true)
    try {
      for (const row of rows) {
        if (!row.archived) {await archiveConversation(row)}
        archived = row
        removed.push(...await deleteArchivedConversation(row))
        archived = undefined
        completed++
      }
      onClose()
    } catch (error) {
      const prefix = rows.length > 1 ? 'Deleted ' + completed + ' of ' + rows.length + ' chats. ' : ''
      if (archived) {deletionFailed(archived, error, prefix)}
      else {report(prefix ? prefix + (error instanceof Error ? error.message : 'Deletion stopped.') : error)}
      if (archived || removed.length) {onClose()}
    } finally {
      if (archived || removed.length) {onRemoved?.()}
      if (removed.length) {discard(removed)}
      invalidate('chats')
      setBusy(false)
    }
  }
  return <Dialog title={'Delete ' + itemName + ' permanently?'} onClose={() => { if (!busy) {onClose()} }}>
    <form onSubmit={e => { e.preventDefault(); void submit() }}>
      <p>The chat and its answers will be removed. Materials, wiki pages and decks created from it stay in your library.</p>
      <div className="dialog__foot">
        <button type="button" className="btn ghost" onClick={onClose} disabled={busy}>Cancel</button>
        <button type="submit" className="btn danger" disabled={busy}>Delete permanently</button>
      </div>
    </form>
  </Dialog>
}

const formats = [
  ['markdown', 'Markdown', 'With a sources section at the end'],
  ['text', 'Plain text', 'Just the conversation'],
  ['quotes', 'Quotes only', 'Every cited line with its source'],
] as const

export function ExportDialog({ entry, onClose }: { entry: Entry; onClose: () => void }) {
  const [format, setFormat] = useState<KbChatExport['format']>('markdown')
  const [busy, setBusy] = useState(false)
  const [changed] = useState(() => [entry.id,...entry.chainIds ?? []].some(id =>
    exportedCanvasText(id).length > 0 || savedCanvasChanges(id).size > 0))
  const [includeViews, setIncludeViews] = useState(true)
  const [warning,setWarning] = useState('')
  const active=useRef<AbortController | null>(null)
  useEffect(()=>()=>active.current?.abort(),[])
  function close() {
    active.current?.abort()
    onClose()
  }
  async function run(download: boolean) {
    if (active.current) {return}
    const task=new AbortController()
    active.current=task
    setBusy(true)
    try {
      const file = await exportConversation(entry, format, includeViews, task.signal)
      if (task.signal.aborted) {return}
      if (download) {
        if (!api.saveTextFile) {throw new Error('Can’t save files in this window.')}
        const result = await api.saveTextFile({ suggested_name: file.file_name, text: file.content })
        if (!result.saved || task.signal.aborted) {return}
        toast('Saved', 'ok')
      } else {await copy(file.content)}
      if (!task.signal.aborted) {onClose()}
    } catch (error) {
      if (task.signal.aborted) {return}
      if (error instanceof CanvasSyncError) {setWarning(error.message)}
      else {report(error)}
    } finally {
      active.current=null
      if (!task.signal.aborted) {setBusy(false)}
    }
  }
  return <Dialog title="Export chat" onClose={close}>
    <p>Citations stay linked to the sources, so the export reads on its own.</p>
    <div className="dlg-add">
      {formats.map(([value, name, note]) => <label key={value} className="dlg-add__row">
        <input type="radio" name="fmt" disabled={busy} checked={format === value} onChange={() => setFormat(value)} />
        <span className="t"><b>{name}</b><small>{note}</small></span>
      </label>)}
      {(changed || warning) && format !== 'quotes' && <label className="dlg-add__row">
        <input type="checkbox" disabled={busy} checked={includeViews} onChange={e => setIncludeViews(e.target.checked)} />
        <span className="t">Append current canvas views<small>The original answers stay in the transcript.</small></span>
      </label>}
    </div>
    {warning && includeViews && format!=='quotes' && <p role="alert">{warning}</p>}
    <div className="dialog__foot">
      <button type="button" className="btn ghost" onClick={close}>Cancel</button>
      <button type="button" className="btn line" disabled={busy} onClick={() => void run(false)}><Icon name="copy" />Copy</button>
      <button type="button" className="btn fill" disabled={busy} onClick={() => void run(true)}><Icon name="download" />Download</button>
    </div>
  </Dialog>
}

export function linkTo(ref: KbRef) {
  if (ref.type === 'chat') {go('chats', { c: ref.id })}
  else {openReader(ref.type === 'page' ? 'wiki' : 'material', ref.id)}
}

export function Overview({ conversation, onClose, loading }: {
  conversation: Conversation; onClose: () => void; loading: boolean
}) {
  const { chat } = conversation
  const { data: rules } = useData('focus:' + chat.id, () => get<KbChatSearchRules>(chatPath(chat.id) + '/search-rules'))
  const sources = citationList(chat.messages)
  const mentioned = new Map<string, KbRef>()
  const attachments = new Map<string, string | undefined>()
  const quotes = new Map<string, KbQuote>()
  const made = new Map<string, Extract<KbMessagePart, {type: 'study' | 'wiki_fix'}>>()
  for (const message of chat.messages) {
    for (const ref of message.input?.mentions ?? []) {mentioned.set(ref.type + '/' + ref.id, ref)}
    for (const id of message.input?.attachments ?? []) {
      attachments.set(id, message.bbFiles?.find(file => file.id === id)?.name ?? attachments.get(id) ?? fileName(id))
    }
    for (const quote of quotesOf(message.input, chat.id)) {quotes.set(JSON.stringify(quote), quote)}
    for (const part of message.parts) {
      if (part.type === 'study' || part.type === 'wiki_fix') {made.set(part.id, part)}
    }
  }
  function showQuote(quote: KbQuote) {
    onClose()
    if (quote.source !== 'chat') {
      openReader(quote.source === 'page' ? 'wiki' : 'material', quote.id, quote.block_id ?? quote.seg ?? undefined)
    } else if (quote.message_id && (quote.id === chat.id || chat.chainIds?.includes(quote.id))) {
      window.dispatchEvent(new CustomEvent('paper:pin-show', {detail: {messageId: quote.message_id}}))
    } else {toast('This quoted answer is unavailable.')}
  }
  function showSource(c: KbCitation) {
    const rows = [...sources.values()].filter(source => source.available)
    const index = rows.indexOf(c)
    if (index < 0) {return}
    onClose()
    openReader('material', c.material_id, c.seg, {rows,index,
      chatId:conversation.source === 'bb' && !conversation.archived ? chat.id : undefined})
  }
  const scope = ({ library: 'Library', materials: 'Materials', wiki: 'Wiki', agent: 'Agent' })[rules?.mode ?? 'library']
  return <Aside onClose={onClose}>
    <div className="as-head"><span className="where">Chat overview</span>
      <button type="button" className="ib sm" data-tip="Close" aria-label="Close" onClick={onClose}><Icon name="x" /></button>
    </div>
    <div className="as-body">
      <h2 className="t-h3">{chat.title}</h2>
      <div className="ov-focus"><Icon name="focus" /><span><small>Focus</small><b>{rules?.label || scope}</b></span>
        {conversation.source === 'bb' && !conversation.archived && <button type="button" className="btn line sm" onClick={() => {
          onClose()
          requestAnimationFrame(() => window.dispatchEvent(new Event('paper:focus')))
        }}>Edit</button>}
      </div>
      {loading && <p className="t-meta" role="status"><AnimalLoader size="inline"/> Loading earlier messages…</p>}
      <h4 className="ov-h">Used sources</h4>
      {sources.size ? <div className="ov-list">{[...sources].map(([key, c]) => <button type="button" key={key} className="ref"
        disabled={!c.available} onClick={() => showSource(c)}><Icon name="file-text" />
        <span className="t">{c.material_title ?? 'Source unavailable'}</span><span className="m">{position(c)}</span></button>)}</div>
        : <p className="t-meta">Nothing cited yet.</p>}
      {attachments.size > 0 && <><h4 className="ov-h">Attachments</h4>
        <div className="ov-list">{[...attachments].map(([id, name]) => isChatFile(id)
          ? <FileChip key={id} id={id} name={name ?? 'File'} icon="file-text" picture />
          : <button type="button" className="ref" key={id}
            onClick={() => { onClose(); openReader('material', id) }}><Icon name="file-text" />
            <span className="t"><FileName id={id} /></span></button>)}</div></>}
      {quotes.size > 0 && <><h4 className="ov-h">Quoted passages</h4>
        <div className="ov-list">{[...quotes].map(([key, quote]) => <button type="button" className="ref" key={key}
          onClick={() => showQuote(quote)}><Icon name="quote" />
          <span className="t" title={quote.text}>{quote.text}</span></button>)}</div></>}
      <h4 className="ov-h">Linked</h4>
      {mentioned.size ? <div className="ov-list">{[...mentioned].map(([key, ref]) => <button type="button" className="ref" key={key}
        onClick={() => { onClose(); linkTo(ref) }}><Icon name={ref.type === 'chat' ? 'message-circle' : 'file-text'} />
        <span className="t">{ref.title}</span></button>)}</div> : <p className="t-meta">No @ mentions in this chat.</p>}
      {made.size > 0 && <h4 className="ov-h">Created here</h4>}
      <div className="ov-list">
        {[...made].map(([key, item]) => item.type === 'study'
          ? <button type="button" className="ref" key={key} onClick={() => go('study', studyRoute(item))}>
            <Icon name="layers" /><span className="t">{item.title}</span><span className="m">Study</span></button>
          : <button type="button" className="ref" key={key} onClick={() => go('wiki', { p: item.page.id })}>
            <Icon name="file-pen" /><span className="t">Fix for «{item.page.title}»</span><span className="m">Wiki</span></button>)}
      </div>
    </div>
  </Aside>
}
