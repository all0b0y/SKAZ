import { api, get, send, toast } from '../core'
import { planQuestion } from '../../../frontend/src/api/bbPlan'
import { finalMessage } from '../../../frontend/src/api/bbPresentation'
import { canvasTurnId } from '../../../frontend/src/api/bbCanvas'
import { mergeBbChatMessages } from '../../../frontend/src/kb/api/bbChatClient'
import { joinedParts, splitCanvas } from './canvas/messages'
import { compactWebNotices, finalAnswerText, knowledgeLabel } from '../shared/liveMarkdown'
import { ru } from './workLabels'
import { canvasIdentity, exportedCanvasText, forgetCanvas, visibleCanvasText } from './canvas/state'
import { CanvasPreferences, checkIdentity, CanvasSyncError, preferenceKey, savedCanvasChanges } from './canvas/preferences'
import type {
  BbChatCursor, BbChatMessage, BbChatRequest, BbChatResponse, BbChatSend, BbChatSnapshot,
  BbCapabilityRequest, KbAnswerBlockPart, KbChatExport, KbChatSummary, KbCitation, KbMessageInput, KbMessagePart, KbQuote,
} from '../types'

export type Snapshot = Extract<BbChatResponse, { kind: 'snapshot' }>
export type Conversation = Omit<Snapshot, 'source'> & { source: 'archive' | 'bb' | 'adoptable' }
export type Draft = Omit<BbChatSend, 'op' | 'requestId' | 'chatId'> & { requestId?: string }
export type Entry = KbChatSummary & { legacy?: boolean; chainIds?: Array<string> }
export type { BbTurn as Turn } from '../../../frontend/src/api/bbTurns'
export { asTurns, turnOrigin } from '../../../frontend/src/api/bbTurns'
export const engineNames = { codex: 'Codex', claude_code: 'Claude Code', opencode: 'OpenCode', hermes: 'Hermes' }

export const chatPath = (id: string) => '/kb/chats/' + encodeURIComponent(id)
// Only the creator knows if a title was generated. A prefix can be literal.
export const chatTitle = (title: string) => title || 'Chat'

export class ChatReadError extends Error {}

function checkSnapshot(reply?: BbChatResponse) {
  if (reply?.kind === 'snapshot' && reply.readError) {
    throw new ChatReadError('Could not verify chat access. Retrying…')
  }
}

function displayChat(chat: BbChatSnapshot): BbChatSnapshot {
  const title = chatTitle(chat.title)
  return title === chat.title ? chat : { ...chat, title }
}

export async function chatRequest(request: BbChatRequest) {
  const reply = await api.bbChat?.(request)
  checkSnapshot(reply)
  if (!reply) {throw new Error('The chat service is unavailable.')}
  if (reply.kind === 'error') {throw Object.assign(new Error(reply.message), { retain: reply.retainRequestId, code: reply.code })}
  if (reply.kind === 'legacy' && request.op !== 'snapshot') {throw new Error('This conversation is read-only.')}
  return reply
}

export async function capability(request: BbCapabilityRequest) {
  const reply = await api.bbCapability?.(request)
  if (!reply) {throw new Error('Chat tools are unavailable.')}
  return reply
}

export async function readConversation(chatId: string): Promise<Conversation | Extract<BbChatResponse, {kind:'redirect'}>> {
  const reply = api.bbChat ? await api.bbChat({ op: 'snapshot', chatId }) : undefined
  checkSnapshot(reply)
  if (reply?.kind === 'redirect') {
    if (!reply.chatId || reply.chatId === chatId) {throw new Error('Could not verify the continuation.')}
    return reply
  }
  if (reply?.kind === 'snapshot') {return { ...reply, chat: displayChat(reply.chat) }}
  if (reply?.kind === 'adoptable') {
    // An empty chat created from a recording or Explore gets a BB binding on its first send.
    const chat = await get<BbChatSnapshot>(chatPath(chatId))
    return { kind: 'snapshot', source: 'adoptable', chat: displayChat(chat), older: null, archived: !!chat.archived }
  }
  // During a startup scan BB cannot validate an adoption yet. The local
  // read-only endpoint excludes both bound and adoptable chats in SQL.
  if (reply?.kind === 'error' && reply.code !== 'BB_CHAT_FAILED') {throw new Error(reply.message)}
  const chat = await get<BbChatSnapshot>(chatPath(chatId), { legacy_only: true }).catch((error: unknown) => {
    if (reply?.kind === 'error') {throw new Error(reply.message, {cause: error})}
    throw error
  })
  return { kind: 'snapshot', source: 'archive', chat: displayChat(chat), older: null, archived: !!chat.archived }
}

/** Only the library knows it for sure: a conversation also fails to open while an agent is starting. */
export const isDeleted = (chatId: string) => get(chatPath(chatId)).then(() => false,
  (error: unknown) => !!error && typeof error === 'object' && 'status' in error && error.status === 404)

// Keep fragment boundaries, Study notes and agent changes identical to export.
export function mergePages(older: Array<BbChatMessage>, current: Array<BbChatMessage>) {
  return older.length ? mergeBbChatMessages(older, current) : current
}

export function blockText(part: KbAnswerBlockPart, chatId?: string, turnId?: string) {
  const block = part.block
  if (block?.kind === 'self_check') {
    const identity = checkIdentity(turnId, part.id, block)
    const choice = chatId ? new CanvasPreferences(chatId, identity, 'check').read('selected')?.[0] : undefined
    if (choice === undefined || block.options[choice] === undefined) {
      return [block.question, ...block.options].join('\n')
    }
  }
  return part.markdown ?? ''
}

function textOfPart(part: KbMessagePart): string {
  switch (part.type) {
    case 'text': return part.text
    case 'answer_block': return blockText(part)
    case 'cite': return '[' + (part.citation.material_title ?? 'Source') + ' · ' + position(part.citation) + ']' +
      (part.citation.quote_status === 'mismatch' ? ' [quote mismatch]' : part.citation.quote_status === 'short' ? ' [quote too short]' : '')
    case 'connection': return '\n\n' + [...part.folders.map(side =>
      side.folder_name + ': ' + side.text + ' ' + textOfPart({type:'cite',citation:side.citation})),
      ...(part.inference ? ['Agent inference: ' + part.inference] : [])].join('\n') + '\n\n'
    case 'web_cite': return part.url
    case 'file': return part.name
    case 'page': return part.page.title
    default: return ''
  }
}

// Archived and pending questions can predate the projected bbPlanNote.
export function questionPresentation(message: BbChatMessage) {
  const text = message.input?.text ?? message.parts.flatMap(part => part.type === 'text' ? [part.text] : []).join('')
  return message.bbPlanNote ? {text,note:message.bbPlanNote} : planQuestion(text)
}

export function textOf(raw: BbChatMessage) {
  if (raw.role === 'user' && (raw.input || raw.parts.every(part => part.type === 'text'))) {
    return questionPresentation(raw).text
  }
  const message = finalMessage(raw)
  const starts = new Set(message.bbAssistant?.fragments.map(fragment => fragment.partStart))
  return message.input?.text ?? joinedParts(message.parts,starts).reduce((text, part, index) => {
    const next = message.role === 'assistant' && part.type === 'text'
      ? splitCanvas(part.text, message.state === 'streaming' ? 'writing' : message.state === 'done' ? 'done' : 'stopped')
        .map(piece => piece.kind === 'text' ? piece.text : '[Canvas]').join('\n')
      : textOfPart(part)
    return next && text && starts.has(index) ? text.trimEnd() + '\n\n' + next : text + next
  }, '')
}

// A passage picked in an answer is sent as a selection. Older questions keep it in quotes.
export function quotesOf(input: KbMessageInput | null | undefined, chatId = ''): Array<KbQuote> {
  if (!input?.selection) {return input?.quotes ?? []}
  const picked = input.selection
  const text = picked.kind === 'text' ? picked.text : picked.title || picked.items.map(item => item.label).join(', ')
  return text ? [{ source: 'chat', id: chatId, message_id: picked.message_id, text }, ...input.quotes] : input.quotes
}

export function copyTextOfQuestion(message: BbChatMessage) {
  if (message.bbInputUnavailable) {return ''}
  const {text} = questionPresentation(message)
  if (text.trim()) {return text}
  const files = message.parts.filter(part => part.type === 'file')
  const names = new Map([...files,...message.bbFiles ?? []].map(file => [file.id, file.name.trim()]))
  const ids = message.input?.attachments.length ? message.input.attachments : [...names.keys()]
  const labels = ids.map(id => names.get(id))
  return labels.every(Boolean) ? labels.map(name => 'Attachment · ' + name).join('\n') : ''
}

const knowledgeCopy = () => '[' + knowledgeLabel(ru()) + ']\n\n'

// Read the canvas again on click, since its controls can change independently
// of the message. Never put an internal tool payload on the clipboard.
export function copyTextOfAnswers(messages: ReadonlyArray<BbChatMessage>, chatId: string) {
  const indexes = new Map<string, number>()
  return messages.flatMap(raw => {
    const message = finalMessage(raw)
    const starts = new Set(message.bbAssistant?.fragments.map(fragment => fragment.partStart))
    const key = JSON.stringify([message.bbOriginChatId ?? chatId,canvasTurnId(message)])
    const canvas = (fallback: string) => {
      const index = indexes.get(key) ?? 0
      indexes.set(key, index + 1)
      return visibleCanvasText(message.bbOriginChatId ?? chatId, message, index, fallback)
    }
    const content = joinedParts(message.parts,starts).reduce((text, part, index) => {
      let next = textOfPart(part)
      if (part.type === 'answer_block' && (part.kind === 'canvas' || part.block?.kind === 'canvas')) {
        next = canvas(part.markdown ?? '')
      } else if (part.type === 'answer_block') {
        next = blockText(part, message.bbOriginChatId ?? chatId, canvasTurnId(message))
      } else if (part.type === 'knowledge') {
        next = knowledgeCopy()
      } else if (part.type === 'text') {
        next = splitCanvas(part.text, message.state === 'done' ? 'done' : 'stopped').map(piece => piece.kind === 'canvas' ? canvas('[Canvas]') : finalAnswerText(piece.text,knowledgeCopy)).join('\n')
      }
      return text && next && starts.has(index) ? text.trimEnd() + '\n\n' + next : text + next
    }, '').trim()
    return content ? [compactWebNotices(content)] : []
  }).join('\n\n')
}

export function position(c: KbCitation) {
  if (c.start_ms !== null) {
    const seconds = Math.floor(c.start_ms / 1000)
    return Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0')
  }
  return c.page !== null ? 'p. ' + c.page : '§ ' + c.seg
}

export const day = (date: string) => {
  const then = new Date(date)
  const now = new Date()
  const age = Math.round((now.setHours(0, 0, 0, 0) - then.setHours(0, 0, 0, 0)) / 86_400_000)
  if (age <= 0) {return 'Today'}
  if (age === 1) {return 'Yesterday'}
  if (age <= 7) {return 'Previous 7 days'}
  if (age <= 30) {return 'Previous 30 days'}
  return 'Older'
}

export async function copy(text: string) {
  if (!text.trim()) {throw new Error('There is nothing to copy.')}
  await window.skazPaper.copyText(text)
  toast('Copied', 'ok')
}

async function canvasHistory(entry:Entry,signal?:AbortSignal) {
  if (entry.legacy) {
    const chat=await get<BbChatSnapshot>(chatPath(entry.id))
    if (chat.id!==entry.id) {throw new CanvasSyncError()}
    return chat.messages
  }
  let before:BbChatCursor | undefined
  const seen=new Set<string>()
  const pages:Array<Array<BbChatMessage>>=[]
  let count=0
  do {
    signal?.throwIfAborted()
    const answer=await chatRequest({op:'snapshot',chatId:entry.id,before})
    if (answer.kind!=='snapshot' || answer.chat.id!==entry.id) {throw new CanvasSyncError()}
    pages.push(answer.chat.messages)
    count+=answer.chat.messages.length
    if (count>10_000 || pages.length>500) {throw new CanvasSyncError()}
    before=answer.older ?? undefined
    if (before) {
      const key=JSON.stringify(before)
      if (seen.has(key)) {throw new CanvasSyncError()}
      seen.add(key)
    }
  } while (before)
  return pages.reverse().reduce((all,page)=>mergePages(all,page),[])
}

type CanvasTurnRef = {chatId:string;turnId:string}
type ExportedView = CanvasTurnRef & {index:number;text:string}

function changesFor(ids:ReadonlySet<string>) {
  const rows=new Map<string,string>()
  for (const id of ids) {
    for (const [key,value] of savedCanvasChanges(id)) {rows.set(key,value)}
  }
  return rows
}

export async function exportConversation(entry: Entry, format: KbChatExport['format'], includeViews = true,
  signal?:AbortSignal): Promise<KbChatExport> {
  // The original is authenticated by the backend. View text never crosses the save-answer boundary.
  const views = includeViews && format !== 'quotes'
  const ids=new Set([entry.id,...entry.chainIds ?? []])
  const saved=views ? changesFor(ids) : new Map<string,string>()
  let file: KbChatExport
  let turns:Array<CanvasTurnRef> | undefined
  if (entry.legacy) {
    file = await get<KbChatExport>(chatPath(entry.id) + '/export', { format })
  }
  else {
    const reply = await chatRequest({ op: 'export', chatId: entry.id, format })
    if (reply.kind !== 'export') {throw new Error('Couldn’t export this chat.')}
    file = reply
    turns=reply.canvasTurns ?? []
  }
  if (!views) {return file}
  signal?.throwIfAborted()
  for (const {chatId} of turns ?? []) {
    if (ids.has(chatId)) {continue}
    ids.add(chatId)
    for (const [key,value] of savedCanvasChanges(chatId)) {saved.set(key,value)}
  }
  const pending=new Map(saved)
  const changes:Array<ExportedView>=[]
  const turnKey=({chatId,turnId}:CanvasTurnRef)=>JSON.stringify([chatId,turnId])
  const order=turns && new Map(turns.map((turn,i)=>[turnKey(turn),i]))
  for (const chatId of ids) {
    for (const row of exportedCanvasText(chatId)) {
      const view={...row,chatId}
      if (order && !order.has(turnKey(view))) {continue}
      changes.push(view)
      if (pending.size) {pending.delete(preferenceKey(chatId,canvasIdentity(view,row.index)))}
    }
  }
  if (pending.size) {
    try {
      const history=await canvasHistory(entry,signal)
      signal?.throwIfAborted()
      const {restoreCanvasViews}=await import('./canvas/export')
      signal?.throwIfAborted()
      for (const view of restoreCanvasViews(entry.id,history,pending,turns)) {
        if (pending.delete(preferenceKey(view.chatId,canvasIdentity(view,view.index)))) {changes.push(view)}
      }
    } catch {
      signal?.throwIfAborted()
      throw new CanvasSyncError()
    }
  }
  const current=changesFor(ids)
  if (pending.size || current.size!==saved.size || [...current].some(([key,value])=>saved.get(key)!==value)) {
    throw new CanvasSyncError()
  }
  if (!changes.length) {return file}
  if (order) {
    changes.sort((a,b)=>(order.get(turnKey(a)) ?? 0)-(order.get(turnKey(b)) ?? 0) || a.index-b.index)
  }
  const heading = format === 'markdown' ? '## Current canvas views' : 'Current canvas views'
  const content = [file.content, heading, ...changes.map(change => change.text)].join('\n\n')
  return {...file, content}
}

export async function archiveConversation(entry: Entry, restore = false) {
  const op = restore ? 'restore' : 'archive'
  if (entry.legacy) {await send('POST', chatPath(entry.id) + '/' + op)}
  else {
    const reply = await chatRequest({ op, chatId: entry.id })
    if (reply.kind !== 'done') {throw new Error('Could not verify the archive change.')}
  }
}

export async function deleteArchivedConversation(entry: Entry) {
  const ids = new Set([entry.id])
  if (entry.legacy) {await send('DELETE', chatPath(entry.id))}
  else {
    const reply = await chatRequest({ op: 'deleteArchived', chatId: entry.id, confirmed: true })
    if (reply.kind !== 'done') {throw new Error('Deletion unconfirmed.')}
    for (const id of reply.chainIds ?? []) {ids.add(id)}
  }
  for (const id of ids) {forgetCanvas(id)}
  return [...ids]
}

declare global {
  interface WindowEventMap {
    'paper:chats-removed': CustomEvent<Array<string>>
    'paper:pin-show': CustomEvent<{ messageId: string }>
  }
}
