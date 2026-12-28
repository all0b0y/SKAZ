import { useLayoutEffect, useSyncExternalStore } from 'react'
import { libraryKey } from '../shared/library'
import { isPageHidden } from '../shared/visibility'
import type { Draft } from '../chats/model'
import type { Choice } from './Picker'
import type { Edits } from './Plan'
import type { Focus } from './Focus'
import type { Item, Token } from './references'
import { restoreFile } from './files'

export interface Marked {
  text: string, messageId: string, chatId: string, index: number, ask?: 'explain' | 'where' | 'wrong',
  cite?: { kind:'material'|'wiki', id:string, seg?:string }
}
export interface Content {
  text:string, tokens:Array<Token>, refs:Array<Item>, pin?:Marked, textOnly?:boolean,
  replyTo?:string
  retry?:{ id:string, payload:Draft, lateText?:string }
}
export const blank: Content = {text:'',tokens:[],refs:[]}
export function populated(d: Content) {return !!(d.text || d.refs.length || d.pin || d.tokens.length || d.textOnly)}
// The send ledger fingerprints the serialized input, including field order.
export function textMessage(text:string): Draft {
  return {input:{text,attachments:[],mentions:[],quotes:[]},context:{}}
}
export function insertCommand(d: Content, command:string, pos:number, slash:boolean) {
  if (slash && /^\/[\w.:-]*$/u.test(d.text)) {
    return {value:{...d,text:command+' ',tokens:[]},pos:command.length+1}
  }
  // Never split a mention or replace a selection that was made before Tools opened.
  const at = d.tokens.find(t => t.start < pos && t.start+t.label.length > pos)?.start ?? pos
  const contents = (at && !/\s/u.test(d.text[at-1] ?? '') ? ' ' : '') + command + ' '
  const tokens = d.tokens.map(t => t.start < at ? t : {...t,start:t.start+contents.length})
  return {value:{...d,text:d.text.slice(0,at)+contents+d.text.slice(at),tokens},pos:at+contents.length}
}

interface RecordV1 {
  schema:1, version:number, current:Content, recovered:Array<Content>, pending?:Content,
  focus?: Partial<Focus>, choice?: Choice, plan?: Edits
}
const empty: RecordV1 = {schema:1,version:0,current:blank,recovered:[]}
const stores = new Map<string,ReturnType<typeof createDraft>>()

function failed(state: RecordV1, content: Content) {
  return populated(state.current) ? {...state,pending:undefined,recovered:[content,...state.recovered]} :
    {...state,pending:undefined,current:content}
}
function isContent(value:unknown): value is Content {
  return !!value && typeof value === 'object' && 'text' in value && typeof value.text === 'string' &&
    'tokens' in value && Array.isArray(value.tokens) && 'refs' in value && Array.isArray(value.refs)
}
function isDraft(data:unknown): data is RecordV1 {
  return !!data && typeof data === 'object' && 'schema' in data && data.schema === 1 &&
    'version' in data && Number.isSafeInteger(data.version) && 'current' in data && isContent(data.current) &&
    'recovered' in data && Array.isArray(data.recovered) && data.recovered.every(isContent) &&
    (!('pending' in data) || isContent(data.pending))
}
const reopen = (content: Content): Content => ({...content,refs:content.refs.map(restoreFile)})
function decode(raw: string) {
  const data: unknown = JSON.parse(raw)
  if (!isDraft(data)) {throw new Error('Unknown draft')}
  data.current = reopen(data.current)
  data.recovered = data.recovered.map(reopen)
  // A restart is not a delivery receipt. Restore the original request ID for an explicit retry.
  return data.pending ? failed(data,data.pending) : data
}

function createDraft(key:string) {
  const disk = window.skazPaper?.draft?.bind(window.skazPaper)
  const listeners = new Set<()=>void>()
  let document = empty
  let status = {ready:!disk, warning:'', document}
  let deleted = false, unreadable = false, detached = false
  let timer:number | undefined
  let reading:Promise<void> | undefined
  function publish(warning = status.warning) {
    status = {ready:true,warning,document}
    listeners.forEach(fn => fn())
  }
  async function open() {
    if (!disk || status.ready) {return}
    try {
      const raw = await disk(key)
      if (raw && !deleted && document === empty) {document = decode(raw)}
      publish()
    } catch {
      unreadable = true
      publish('The saved draft could not be opened. New edits will stay in this window only.')
    }
  }
  // Electron's paperDrafts serializes IPC calls per key. Hand the latest
  // version to it immediately on exit, even if an older write is in flight.
  function flush() {
    if (timer === undefined) {return}
    window.clearTimeout(timer)
    timer = undefined
    if (!disk || unreadable || deleted) {return}
    const saved = document
    const used = populated(saved.current) || saved.pending || saved.recovered.length || saved.plan || saved.focus || saved.choice
    return disk(key, used ? JSON.stringify(saved) : null).then(() => {
      if (status.warning && !deleted) {publish('')}
    }).catch(() => {
      if (!deleted) {publish('Draft storage is unavailable. Keep this window open until you send.')}
    })
  }
  function update(change: Partial<RecordV1>) {
    const fields: Array<keyof RecordV1> = ['current','pending','plan','focus','choice','recovered']
    if (deleted || !fields.some(field => field in change && change[field] !== document[field])) {return}
    document = {...document,...change,version:document.version+1}
    if (disk && !unreadable) {
      window.clearTimeout(timer)
      timer = window.setTimeout(() => {void flush()},250)
    }
    publish()
    if ('pending' in change || detached || isPageHidden()) {return flush()}
  }
  function patch(change: Partial<RecordV1>) {void update(change)}
  return {
    key, load:() => reading ??= open(), patch, flush,
    read: () => document,
    snapshot: () => status,
    subscribe:(listener:()=>void) => {
      listeners.add(listener)
      detached = false
      return () => {listeners.delete(listener);detached = listeners.size === 0}
    },
    edit(this:void, next:Content | ((old:Content)=>Content)) {
      const old = document.current
      const current = typeof next === 'function' ? next(old) : next
      const different = old.retry && current.retry === old.retry && (current.text !== old.text ||
        current.pin !== old.pin || current.textOnly !== old.textOnly || current.refs !== old.refs || current.tokens !== old.tokens)
      patch({current:different ? {...current,retry:undefined} : current})
    },
    offer(content:Content) {
      patch(populated(document.current) ? {recovered:[content,...document.recovered]} : {current:content})
    },
    start(content: Content) {return update({pending:content,current:blank})},
    redirect(previous:Content, content:Content) {
      if (document.pending === previous) {return update({pending:content})}
    },
    finish(content:Content, accepted:boolean, retain = true) {
      if (document.pending !== content) {return}
      if (!accepted) {patch(failed(document,retain ? content : {...content,retry:undefined}));return}
      patch({pending:undefined,...(!populated(document.current) && !document.recovered.length && {choice:undefined,focus:undefined})})
    },
    recover(index:number) {
      const current = document.recovered[index]
      if (!current) {return}
      const recovered = document.recovered.filter((_,i) => i !== index)
      if (populated(document.current)) {recovered.push(document.current)}
      patch({current,recovered})
    },
    discard() {deleted = true;window.clearTimeout(timer);document = empty;publish()}
  }
}
// A chat's id belongs to its library already. The two fields for a new chat are the same in each one.
const own = (key:string) => key === 'new' || key === 'beside' ? libraryKey(key) : key

export function dropDraft(name:string) {
  const key = own(name)
  stores.get(key)?.discard()
  stores.delete(key)
  return window.skazPaper?.draft?.(key,null)
}
export function draftStore(name:string) {
  const key = own(name)
  const current = stores.get(key)
  if (current) {return current}
  const next = createDraft(key)
  stores.set(key,next)
  return next
}
export type DraftStore = ReturnType<typeof draftStore>

// This is a local recovery offer, never part of the continuation payload.
// Unlike an ordinary retry it belongs to a different provider and must not
// reuse an old request id or a grant. Source access is checked on restoration.
export async function offerDrafts(previous:string, next:string) {
  const source = draftStore(previous)
  await source.load()
  const {current,recovered} = source.read()
  const drafts = [current,...recovered].flatMap(value => populated(value) ? [{...value,retry:undefined,replyTo:undefined}] : [])
  if (!drafts.length || previous === next) {return}
  const target = draftStore(next)
  await target.load()
  const before = target.read()
  const seen = new Set([before.current,...before.recovered].map(row => JSON.stringify(row)))
  const fresh = drafts.filter(row => !seen.has(JSON.stringify(row)))
  if (fresh.length) {target.patch({recovered:[...before.recovered,...fresh]})}
}

export function useDraft(key:string) {
  const store = draftStore(key)
  const snapshot = useSyncExternalStore(store.subscribe,store.snapshot)
  useLayoutEffect(() => {
    void store.load()
    const hide = () => {if (isPageHidden()) {void store.flush()}}
    const flush = () => {void store.flush()}
    window.addEventListener('pagehide',flush)
    window.addEventListener('beforeunload',flush)
    document.addEventListener('visibilitychange',hide)
    document.addEventListener('paper-visibility',hide)
    return () => {
      window.removeEventListener('pagehide',flush)
      window.removeEventListener('beforeunload',flush)
      document.removeEventListener('visibilitychange',hide)
      document.removeEventListener('paper-visibility',hide)
      flush()
    }
  },[store])
  return {store,...snapshot}
}
