import { useEffect, useSyncExternalStore } from 'react'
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
  retry?:{ id:string, payload:Draft }
}
export const blank: Content = {text:'',tokens:[],refs:[]}
export function populated(d: Content) {return !!(d.text || d.refs.length || d.pin || d.tokens.length || d.textOnly)}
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
  let deleted = false, unreadable = false
  let writing:Promise<void> | undefined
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
  // Coalesce typing while a write is in progress. A newer version always
  // follows the older one, including an acknowledgement after navigation.
  async function save() {
    if (!disk || unreadable || deleted) {return}
    let saved: RecordV1
    do {
      saved = document
      const used = populated(saved.current) || saved.pending || saved.recovered.length || saved.plan || saved.focus || saved.choice
      try {
        await disk(key, used ? JSON.stringify(saved) : null)
        if (status.warning) {publish('')}
      } catch {publish('Draft storage is unavailable. Keep this window open until you send.')}
    } while (saved !== document && !deleted)
  }
  function patch(change: Partial<RecordV1>) {
    const fields: Array<keyof RecordV1> = ['current','pending','plan','focus','choice','recovered']
    if (deleted || !fields.some(field => field in change && change[field] !== document[field])) {return}
    document = {...document,...change,version:document.version+1}
    publish()
    if (disk && !unreadable && !writing) {
      writing = save().finally(() => {writing = undefined})
    }
  }
  return {
    load:() => reading ??= open(), patch,
    read: () => document,
    snapshot: () => status,
    subscribe:(listener:()=>void) => { listeners.add(listener); return () => {listeners.delete(listener)} },
    edit:(next:Content | ((old:Content)=>Content)) => {patch({current:typeof next === 'function' ? next(document.current) : next})},
    start(content: Content) {patch({pending:content,current:blank});return writing},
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
    discard() {deleted = true;document = empty;publish()}
  }
}
export function dropDraft(key:string) {
  stores.get(key)?.discard()
  stores.delete(key)
  return window.skazPaper?.draft?.(key,null)
}
export function draftStore(key:string) {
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
  const drafts = [current,...recovered].flatMap(value => populated(value) ? [{...value,retry:undefined}] : [])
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
  useEffect(() => {void store.load()},[store])
  return {store,...snapshot}
}
