import { tokenLabel } from '../composer/references'
import { get } from '../core'
import type { Material, Page } from '../materials/catalog'
import type {
  BbChatMessage, BbChatSnapshot, KbChatSearchRules, KbMaterial, KbMessageInput, KbPage,
  KbPassage, KbQuote, KbRef, KbSourceRef,
} from '../types'
import { chatPath, chatRequest } from './model'

const unavailable = 'A source is unavailable in this chat. Check its focus and the original source.'
const changedQuote = 'A quote could not be verified against its source. Check the original passage.'
const changedLink = 'Keep each original @reference intact and unambiguous. You can move it within the question.'
const localOnly = 'This reference belongs to its original chat. Add it again in a new message.'

export function editNotice(input: KbMessageInput | null) {
  if (input?.selection || input?.mentions.some(ref => ref.type === 'chat')) {return localOnly}
  if (!input || !(input.attachments.length || input.mentions.length || input.quotes.length)) {
    // BB may expose only the visible question. Never reconstruct IDs from its text.
    return 'Only the edited text will be sent. The original chat will be archived.'
  }
  const counts = [[input.attachments.length, 'file'], [input.mentions.length, 'reference'], [input.quotes.length, 'quote']] as const
  const details = counts.flatMap(([n, word]) => n ? [n + ' ' + word + (n === 1 ? '' : 's')] : [])
  if (input.text_only) {details.push('text only')}
  return 'Sending ' + details.join(', ') + '.' + (input.mentions.length ? ' Keep the original @names intact.' : '') +
    ' The original chat will be archived.'
}

// The wire format stores ordered references, without offsets. Question uses
// the same token labels. Keep chips detached and never infer a source from @.
function mentions(input: KbMessageInput, text: string) {
  const chips: Array<KbRef> = []
  const links: Array<{ at: number; end: number; ref: KbRef }> = []
  for (const ref of input.mentions) {
    if (ref.type === 'chat') {throw new Error(localOnly)}
    if (!ref.title.trim()) {throw new Error(changedLink)}
    const label = tokenLabel(ref.title)
    const before = input.text.indexOf(label)
    const at = text.indexOf(label)
    if (before < 0 && at < 0) {chips.push(ref); continue}
    if (before < 0 || at < 0 || input.text.indexOf(label, before + 1) >= 0 || text.indexOf(label, at + 1) >= 0
      || /[\p{L}\p{M}\p{N}_@]$/u.test(text.slice(0, at)) || /^[\p{L}\p{M}\p{N}_]/u.test(text.slice(at + label.length))) {
      throw new Error(changedLink)
    }
    links.push({at, end: at + label.length, ref})
  }
  links.sort((a, b) => a.at - b.at)
  let end = 0
  for (const link of links) {
    if (link.at < end) {throw new Error(changedLink)}
    end = link.end
  }
  // Some older material tokens contain an author alias instead of a title.
  // They cannot safely be distinguished from unattached typed @names.
  if (chips.length && (input.text.match(/(?:^|[\s(«"])@/gu)?.length ?? 0) > links.length) {
    throw new Error('A shortened @name cannot be matched to its source. Add the source again in a new message.')
  }
  return [...chips, ...links.map(link => link.ref)]
}

function normalized(text: string) {
  return text.normalize('NFC').replaceAll(/\s+/gu, ' ').trim()
}

function checkAnswer(messages: Array<BbChatMessage>, quote: KbQuote) {
  const answer = messages.find(m => m.id === quote.message_id && m.role === 'assistant' && m.state === 'done')
  const text = answer?.parts.flatMap(part => part.type === 'text' ? [part.text] : []).join('\n')
  if (!text || quote.block_id || !normalized(text).includes(normalized(quote.text))) {
    throw new Error(changedQuote)
  }
}

function checkScope(chat: BbChatSnapshot, rules: KbChatSearchRules, kind: 'material' | 'page', id: string, folders: Array<string>) {
  const related = (ref: KbSourceRef) => ref.kind === kind ? ref.id === id : ref.kind === 'folder' && folders.includes(ref.id)
  if ((chat.recording_material_id && (kind !== 'material' || chat.recording_material_id !== id))
    || (chat.folder_ids.length && !chat.folder_ids.some(folder => folders.includes(folder)))
    || (rules.mode === 'wiki' && kind !== 'page') || (rules.mode === 'materials' && kind !== 'material')
    || rules.excluded.some(related)
    || (rules.sources_only && !rules.sources.some(ref => related(ref) && (ref.kind !== 'folder' || kind === 'material')))) {
    throw new Error(unavailable)
  }
}

// In BB, compose can omit an out-of-scope mention or a stale quote. Preflight
// before creating the copy. BB still authorizes the actual send independently.
async function checkSources(chat: BbChatSnapshot, input: KbMessageInput) {
  const rules = await get<KbChatSearchRules>(chatPath(chat.id) + '/search-rules')
  if (rules.mode === 'agent') {throw new Error(unavailable)}
  const materials = new Set(input.attachments)
  const pages = new Set<string>()
  for (const ref of input.mentions) {(ref.type === 'page' ? pages : materials).add(ref.id)}
  for (const quote of input.quotes) {
    if (quote.source !== 'chat') {(quote.source === 'page' ? pages : materials).add(quote.id)}
  }
  for (const id of materials) {
    const rows = await get<Page<Material>>('/kb/paper/materials', { id, limit: 1 })
    const item = rows.items[0]
    if (!item || item.id !== id || item.status !== 'ready') {throw new Error(unavailable)}
    checkScope(chat, rules, 'material', id, [item.folder_id])
    for (const quote of input.quotes.filter(q => q.source === 'material' && q.id === id)) {
      const path = '/kb/materials/' + encodeURIComponent(id)
      const seg = quote.seg ?? undefined
      const source = seg === undefined ? await get<KbMaterial>(path) : await get<KbPassage>(path + '/passage', { seg })
      const needle = normalized(quote.text)
      if (('material_id' in source ? source.material_id : source.id) !== id || !source.fragments.some(row =>
        (seg === undefined || row.seg === seg) && normalized(row.text).includes(needle))) {throw new Error(changedQuote)}
    }
  }
  for (const id of pages) {
    const page = await get<KbPage>('/kb/wiki/pages/' + encodeURIComponent(id))
    if (page.id !== id) {throw new Error(unavailable)}
    checkScope(chat, rules, 'page', id, page.folders)
    for (const quote of input.quotes.filter(q => q.source === 'page' && q.id === id)) {
      const needle = normalized(quote.text)
      if (!page.blocks.some(row => (!quote.block_id || row.id === quote.block_id) && normalized(row.text).includes(needle))) {
        throw new Error(changedQuote)
      }
    }
  }
}

export async function editedInput(chat: BbChatSnapshot, question: BbChatMessage, text: string, messages: Array<BbChatMessage>): Promise<KbMessageInput> {
  if (chat.discuss_finding) {throw new Error('Start a new discussion from this finding.')}
  if (text.length > 100_000) {throw new Error('Use up to 100,000 characters in one message.')}
  const input = question.input
  if (input?.selection || (input && 'context' in input) || question.parts.some(p => p.type !== 'text' && p.type !== 'text_only')) {
    throw new Error(localOnly)
  }
  if (!input) {return { text, mentions: [], attachments: [], quotes: [] }}
  if ([input.mentions, input.attachments, input.quotes].some(items => items.length > 32)
    || input.quotes.some(quote => quote.text.length > 8000)) {
    throw new Error('The saved references exceed the size this chat can send.')
  }
  const next = { ...input, text, mentions: mentions(input, text) }
  if (!next.mentions.length && !next.attachments.length && !next.quotes.length) {return next}
  const position = messages.findIndex(message => message.id === question.id)
  if (position < 0) {throw new Error('Check the latest question before editing again.')}
  const prior = messages.slice(0, position)
  let answerId: string | undefined
  for (const quote of next.quotes) {
    if (!normalized(quote.text)) {throw new Error(changedQuote)}
    if (quote.source !== 'chat') {continue}
    if (quote.id !== chat.id || !quote.message_id || (answerId && quote.message_id !== answerId)) {throw new Error(localOnly)}
    answerId = quote.message_id
    checkAnswer(prior, quote)
  }
  await checkSources(chat, next)
  return next
}

export async function inputForCopy(chat: BbChatSnapshot, target: string, input: KbMessageInput) {
  if (!input.mentions.length && !input.attachments.length && !input.quotes.length) {return input}
  // Only an identical, completed message ID retained by the fork is usable.
  // Searching by quote text would silently pick an unrelated answer.
  const copy = await chatRequest({ op: 'snapshot', chatId: target })
  if (copy.kind !== 'snapshot' || copy.source !== 'bb' || copy.archived || copy.chat.id !== target
    || copy.chat.state !== 'idle' || copy.chat.waiting_for_user || copy.chat.discuss_finding
    || copy.chat.engine !== chat.engine || (copy.chat.branch_of && copy.chat.branch_of.id !== chat.id)
    || copy.chat.recording_material_id !== chat.recording_material_id
    || copy.chat.folder_ids.length !== chat.folder_ids.length || chat.folder_ids.some(id => !copy.chat.folder_ids.includes(id))) {
    throw new Error(localOnly)
  }
  return { ...input, quotes: input.quotes.map(quote => {
    if (quote.source !== 'chat') {return quote}
    checkAnswer(copy.chat.messages, quote)
    return { ...quote, id: target }
  }) }
}
