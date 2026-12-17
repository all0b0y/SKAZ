import { useState } from 'react'
import { api, Aside, Dialog, get, go, Icon, invalidate, openReader, RenameBar, report, send, toast, useData } from '../core'
import type { KbChatExport, KbChatSearchRules, KbCitation, KbMessagePart, KbRef } from '../types'
import { archiveConversation, chatPath, chatRequest, copy, deleteArchivedConversation, exportConversation, position } from './model'
import type { Conversation, Entry } from './model'
import { citationList } from './answer'
import { studyRoute } from '../study/route'

function discard(ids: Array<string>) {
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
        await deleteArchivedConversation(row)
        discard([row.id])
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
  if (!first) {return null}
  if (kind === 'rename') {return <RenameBar title="Chat title" value={first.title} onClose={onClose} onSave={async name => {
    if (first.legacy) {await send('PATCH', chatPath(first.id), { title: name })}
    else {await chatRequest({ op: 'rename', chatId: first.id, title: name })}
    invalidate('chats')
  }} />}
  const itemName = rows.length > 1 ? rows.length + ' chats' : '«' + first.title + '»'
  async function submit() {
    if (busy || !first) {return}
    const removed: Array<string> = []
    let archived: Entry | undefined
    setBusy(true)
    try {
      for (const row of rows) {
        if (!row.archived) {await archiveConversation(row)}
        archived = row
        await deleteArchivedConversation(row)
        archived = undefined
        removed.push(row.id)
      }
      onClose()
    } catch (error) {
      const prefix = rows.length > 1 ? 'Deleted ' + removed.length + ' of ' + rows.length + ' chats. ' : ''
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
  async function run(download: boolean) {
    setBusy(true)
    try {
      const file = await exportConversation(entry, format)
      if (download) {
        if (!api.saveTextFile) {throw new Error('Can’t save files in this window.')}
        const result = await api.saveTextFile({ suggested_name: file.file_name, text: file.content })
        if (!result.saved) {return}
        toast('Saved', 'ok')
      } else {await copy(file.content)}
      onClose()
    } catch (error) { report(error) } finally { setBusy(false) }
  }
  return <Dialog title="Export chat" onClose={onClose}>
    <p>Citations stay linked to the sources, so the export reads on its own.</p>
    <div className="dlg-add">
      {formats.map(([value, name, note]) => <label key={value} className="dlg-add__row">
        <input type="radio" name="fmt" checked={format === value} onChange={() => setFormat(value)} />
        <span className="t"><b>{name}</b><small>{note}</small></span>
      </label>)}
    </div>
    <div className="dialog__foot">
      <button type="button" className="btn ghost" onClick={onClose}>Cancel</button>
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
  const made = new Map<string, Extract<KbMessagePart, {type: 'study' | 'wiki_fix'}>>()
  for (const message of chat.messages) {
    for (const ref of message.input?.mentions ?? []) {mentioned.set(ref.type + '/' + ref.id, ref)}
    for (const part of message.parts) {
      if (part.type === 'study' || part.type === 'wiki_fix') {made.set(part.id, part)}
    }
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
        {conversation.source === 'bb' && <button type="button" className="btn line sm" onClick={() => {
          onClose()
          requestAnimationFrame(() => window.dispatchEvent(new Event('paper:focus')))
        }}>Edit</button>}
      </div>
      {loading && <p className="t-meta" role="status">Loading earlier messages…</p>}
      <h4 className="ov-h">Used sources</h4>
      {sources.size ? <div className="ov-list">{[...sources].map(([key, c]) => <button type="button" key={key} className="ref"
        disabled={!c.available} onClick={() => showSource(c)}><Icon name="file-text" />
        <span className="t">{c.material_title ?? 'Source unavailable'}</span><span className="m">{position(c)}</span></button>)}</div>
        : <p className="t-meta">Nothing cited yet.</p>}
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
