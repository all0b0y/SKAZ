// Подставной мост для настоящего экрана чата: считает каждый запрос окна.
import { act, render } from '@testing-library/react'

export type Written = { text: string; mentions: Array<{ id: string; type: string; title: string }>; quotes: Array<object>; attachments: Array<string> }
/** What the window asks of the desktop. A fake reads only the fields of its own request. */
export type Ask = { op: string; action: string; path: string; method: string; offset: number; limit: number; since?: number
  chatId: string; requestId: string; input: Written }
type Handler = (request: Ask) => Promise<object>
type Watcher = (id: string, text?: string, changes?: Array<string>) => void
export type Row = { id: string; role: string; created_at: string; engine: string; model: string; seq: number; state: string
  failure: string | null; parts: Array<object>; input: Written | null; saved_page_id: string | null; bbRequestId?: string
  bbFiles?: Array<{ id: string; name: string }> }
export type Chat = { id: string; title: string; engine: string; model: string; effort: string; created_at: string; updated_at: string
  state: string; pinned: boolean; unread: boolean; recording_material_id: string | null; folder_ids: Array<string>; last_preview: string
  cursor: number; messages: Array<Row> }

export const h = {
  calls: new Array<{ kind: string; op: string; arg?: unknown }>(),
  listeners: new Set<Watcher>(),
  chat: makeChat(0),
  queue: new Array<{ id: string; text: string }>(),
  sources: null as null | ((input: Written) => object),
  interactions: new Array<object>(),
  drafts: new Array<string | null>(),
  failSend: false,
  mentions: { materials: new Array<object>(), pages: new Array<object>(), chats: new Array<object>(), folders: new Array<object>(), material_meta: {} },
}
const log = (kind: string, op: string, arg?: unknown) => h.calls.push({ kind, op, arg })
/** Observers of the page. A test calls them by hand: jsdom has no layout. */
export class Resize {
  static all: Array<Resize> = []
  cb: (entries: Array<object>) => void
  constructor(cb: (entries: Array<object>) => void) { this.cb = cb; Resize.all.push(this) }
  observe() {}
  disconnect() {}
  unobserve() {}
}
const replies = new Map<string, unknown>([
  ['/kb/agents/prefs', { default: 'codex', hidden_agents: [], providers: {}, models: {}, provider_models: {}, favorites: [], last_choices: {} }],
  ['/kb/accounts', { accounts: [], providers: [], agents: { codex: [], opencode: [], hermes: [] } }],
  ['/kb/paper/language', { output_language: 'same' }],
  ['/kb/settings/tools', { skills: [], mcp: [] }],
  ['/kb/chats', []],
  ['/kb/chats/archived', { chats: [] }],
])
function reply(path: string) {
  if (path.endsWith('/search-rules')) {
    return { mode: 'library', sources: [], excluded: [], web_mode: 'ask', time_window: 'any', sources_only: false, web_revision: '1' }
  }
  if (path.endsWith('/web-search')) { return { allowed: false } }
  return path === '/kb/paper/mentions' ? h.mentions : replies.get(path) ?? {}
}
const chatHandler: Handler = async r => {
  log('bbChat', r.op, r)
  if (r.op === 'snapshot') { return { kind: 'snapshot', source: 'bb', chat: structuredClone(h.chat), older: null, archived: false } }
  if (r.op === 'list') { return { kind: 'list', chats: [], boundChatIds: [], total: 0 } }
  if (r.op === 'queue') { return { kind: 'queue', items: structuredClone(h.queue) } }
  if (r.op === 'send' && h.failSend) { return { kind: 'done' } } // доставка не подтверждена
  if (r.op === 'send') { return { kind: 'sent', delivery: 'sent', chatId: r.chatId, requestId: r.requestId } }
  if (r.op === 'previewSources') {
    return { kind: 'sources', requires_visual: false, can_text_only: false, ...(h.sources?.(r.input) ??
      { sources: r.input.mentions.map((_, index) => ({ kind: 'mention', index, state: 'included' })) }) }
  }
  return { kind: 'done' }
}
const capabilityHandler: Handler = async r => {
  log('bbCapability', r.op, r)
  if (r.op === 'interactions.list') { return { kind: 'interactions', native: [], resolved: [], questions: [] } }
  if (r.op === 'product.list') { return { kind: 'product', interactions: h.interactions } }
  if (r.op === 'usage.get') { return { kind: 'usage', usage: {} } }
  if (r.op === 'toolGrants.list') { return { kind: 'toolGrants', nativeCount: 0, productCount: 0 } }
  if (r.op === 'skills.list') { return { kind: 'skills', skills: [] } }
  return { kind: 'ok' }
}
const providerHandler: Handler = async r => {
  log('bbProvider', r.action, r)
  if (r.action === 'statuses') { return { ok: true, action: 'statuses', providers: [{ id: 'codex', enabled: true, health: 'ready' }] } }
  return { ok: true, action: r.action, models: [{ id: 'm1', displayName: 'M1', reasoning: ['low', 'high'], defaultReasoning: 'low', isDefault: true, routeProviderId: null }] }
}
const requestHandler: Handler = async r => {
  log('http', r.method + ' ' + r.path, r)
  return { ok: true, data: reply(r.path) }
}
/** The bridge of the preload script. A test may replace one of its handlers. */
export const bridge = {
  onBbChanged: (fn: Watcher) => { h.listeners.add(fn); return () => h.listeners.delete(fn) },
  bbWatch: async (id: string) => log('ipc', 'bbWatch', id),
  bbChat: chatHandler, bbCapability: capabilityHandler, bbProvider: providerHandler, request: requestHandler,
}
Object.assign(window, {
  skaz: bridge,
  skazPaper: {
    timings: async () => {}, warmup: async () => {}, bbPhase: async () => 'ready', onSession: () => () => {},
    draft: async (_key: string, value?: string | null) => {
      if (value !== undefined) { log('draft', 'write', value?.length ?? 0); h.drafts.push(value) }
      return null
    },
    copyText: async (t: string) => { log('clip', 'copy', t) },
  },
  matchMedia: (q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }),
  ResizeObserver: Resize,
  IntersectionObserver: class { observe() {} disconnect() {} },
  CSS: { supports: () => true, escape: (s: string) => s },
})
Object.defineProperty(navigator, 'userActivation', { configurable: true, value: { hasBeenActive: false, isActive: false } })
Object.assign(Element.prototype, {
  animate: () => ({ finished: Promise.resolve(), cancel() {}, onfinish: null, then(f?: () => void) { f?.() } }),
  scrollIntoView() {}, scrollTo() {}, scrollBy() {},
})

export function answer(id: string, seq: number, text = 'Ответ ' + id): Row {
  return { id, role: 'assistant', created_at: '2026-12-27T10:00:01Z', engine: 'codex', model: 'm1', seq, state: 'done',
    failure: null, parts: [{ type: 'text', text }], input: null, saved_page_id: null }
}
export function question(id: string, seq: number, text = 'Вопрос ' + id, input?: Written): Row {
  return { id, role: 'user', created_at: '2026-12-27T10:00:00Z', engine: 'codex', model: 'm1', seq, state: 'done',
    failure: null, parts: [{ type: 'text', text }], input: input ?? { text, mentions: [], quotes: [], attachments: [] }, saved_page_id: null }
}
export function makeChat(turns = 2, state = 'idle'): Chat {
  const messages: Array<Row> = []
  for (let i = 0; i < turns; i++) { messages.push(question('q' + i, i * 2 + 1), answer('a' + i, i * 2 + 2)) }
  return { id: 'chat', title: 'Тема', engine: 'codex', model: 'm1', effort: 'low', created_at: '2026-12-27T10:00:00Z',
    updated_at: '2026-12-27T10:00:00Z', state, pinned: false, unread: false, recording_material_id: null, folder_ids: [],
    last_preview: '', cursor: 1, messages }
}
export const sleep = (ms: number) => act(async () => { await new Promise(r => { setTimeout(r, ms) }) })
function found<E extends Element>(selector: string): E {
  const element = document.querySelector<E>(selector)
  if (!element) { throw new Error('Nothing on the page matches ' + selector) }
  return element
}
export function shell() {
  document.body.innerHTML = '<div class="kb-app"><div class="kb-side__in"></div><div id="tb-mid"></div><div id="root"></div></div>'
  return render(<div/>, { container: found<HTMLElement>('#root') })
}
export const count = (kind: string, op: string) => h.calls.filter(c => c.kind === kind && c.op === op).length
export const field = () => found<HTMLTextAreaElement>('textarea[aria-label="Message"]')
