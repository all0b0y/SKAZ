import { api, get, send, toast } from '../core'
import type {
  BbChatMessage, BbChatRequest, BbChatResponse, BbChatSend, BbChatSnapshot,
  BbCapabilityRequest, KbChatExport, KbChatSummary, KbCitation, KbMessagePart,
} from '../types'

export type Snapshot = Extract<BbChatResponse, { kind: 'snapshot' }>
export type Conversation = Omit<Snapshot, 'source'> & { source: 'archive' | 'bb' | 'adoptable' }
export type Draft = Omit<BbChatSend, 'op' | 'requestId' | 'chatId'>
export type Entry = KbChatSummary & { legacy?: boolean }
export type Turn = { id: string; question?: BbChatMessage; answers: Array<BbChatMessage> }
export const engineNames = { codex: 'Codex', claude_code: 'Claude Code', opencode: 'OpenCode', hermes: 'Hermes' }

export const chatPath = (id: string) => '/kb/chats/' + encodeURIComponent(id)
// Older copies carry this prefix in storage. Display them without issuing a rename.
export const chatTitle = (title: string) => title.replace(/^(?:Branch of )+/u, '') || 'Chat'

function displayChat(chat: BbChatSnapshot): BbChatSnapshot {
  const title = chatTitle(chat.title)
  return title === chat.title ? chat : { ...chat, title }
}

export async function chatRequest(request: BbChatRequest) {
  const reply = await api.bbChat?.(request)
  if (!reply) {throw new Error('The chat service is unavailable.')}
  if (reply.kind === 'error') {throw Object.assign(new Error(reply.message), { retain: reply.retainRequestId })}
  if (reply.kind === 'legacy' && request.op !== 'snapshot') {throw new Error('This conversation is read-only.')}
  return reply
}

export async function capability(request: BbCapabilityRequest) {
  const reply = await api.bbCapability?.(request)
  if (!reply) {throw new Error('Chat tools are unavailable.')}
  return reply
}

export async function readConversation(chatId: string): Promise<Conversation> {
  const reply = api.bbChat ? await api.bbChat({ op: 'snapshot', chatId }) : undefined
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

export function asTurns(messages: Array<BbChatMessage>): Array<Turn> {
  const turns: Array<Turn> = []
  for (const message of messages) {
    if (message.role === 'user') {
      turns.push({ id: message.id, question: message, answers: [] })
    } else {
      const current = turns.at(-1)
      if (current) {current.answers.push(message)}
      else {turns.push({ id: message.id, answers: [message] })}
    }
  }
  return turns
}

// A BB page can start in the middle of a native turn. Reunite fragments by
// their stable IDs so repeated cursor boundaries never duplicate the text.
function combineAnswer(left: BbChatMessage, right: BbChatMessage): BbChatMessage {
  const a = left.bbAssistant
  const b = right.bbAssistant
  if (!a || !b || a.turnId !== b.turnId) {return right}
  const pieces = new Map<string, { meta: typeof a.fragments[number]; content: Array<KbMessagePart> }>()
  for (const message of [left, right]) {
    for (const meta of message.bbAssistant?.fragments ?? []) {
      pieces.set(meta.callId ?? meta.id, { meta, content: message.parts.slice(meta.partStart, meta.partEnd) })
    }
  }
  const parts: Array<KbMessagePart> = []
  const fragments = [...pieces.values()].sort((x, y) => x.meta.sourceSeqStart - y.meta.sourceSeqStart)
    .map(({ meta, content }) => {
      const partStart = parts.length
      parts.push(...content)
      return { ...meta, partStart, partEnd: parts.length }
    })
  return { ...right, seq: left.seq, parts, bbAssistant: { ...b, fragments, beforePartial: a.beforePartial } }
}

export function mergePages(older: Array<BbChatMessage>, current: Array<BbChatMessage>) {
  if (!older.length) {return current}
  const messages = new Map(older.map(m => [m.id, m]))
  for (const message of current) {
    const previous = messages.get(message.id)
    messages.set(message.id, previous ? combineAnswer(previous, message) : message)
  }
  return [...messages.values()]
}

export function textOf(message: BbChatMessage) {
  const starts = new Set(message.bbAssistant?.fragments.map(fragment => fragment.partStart))
  const value = (part: KbMessagePart) => {
    switch (part.type) {
      case 'text': return part.text
      case 'answer_block': return part.markdown ?? ''
      case 'cite': return '[' + (part.citation.material_title ?? 'Source') + ' · ' + position(part.citation) + ']'
      case 'web_cite': return part.url
      case 'file': return part.name
      case 'page': return part.page.title
      default: return ''
    }
  }
  return message.input?.text ?? message.parts.reduce((text, part, index) => {
    const next = value(part)
    return next && text && starts.has(index) ? text.trimEnd() + '\n\n' + next : text + next
  }, '')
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
  await window.skazPaper.copyText(text)
  toast('Copied', 'ok')
}

export async function exportConversation(entry: Entry, format: KbChatExport['format']) {
  if (entry.legacy) {return get<KbChatExport>(chatPath(entry.id) + '/export', { format })}
  const reply = await chatRequest({ op: 'export', chatId: entry.id, format })
  if (reply.kind !== 'export') {throw new Error('Couldn’t export this chat.')}
  return reply
}

export async function archiveConversation(entry: Entry, restore = false) {
  const op = restore ? 'restore' : 'archive'
  if (entry.legacy) {await send('POST', chatPath(entry.id) + '/' + op)}
  else {await chatRequest({ op, chatId: entry.id })}
}

export async function deleteArchivedConversation(entry: Entry) {
  if (entry.legacy) {await send('DELETE', chatPath(entry.id))}
  else {await chatRequest({ op: 'deleteArchived', chatId: entry.id, confirmed: true })}
}

export async function forkForEdit(chatId: string, messageId: string) {
  const reply = await chatRequest({ op: 'fork', requestId: crypto.randomUUID(), chatId, messageId })
  if (reply.kind !== 'forked' || !reply.chatId || reply.chatId === chatId) {throw new Error('Couldn’t verify the edited chat.')}
  return reply.chatId
}

declare global {
  interface WindowEventMap {
    'paper:chats-removed': CustomEvent<Array<string>>
    'paper:pin-show': CustomEvent<{ messageId: string }>
  }
}
