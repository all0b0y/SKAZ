import { useEffect, useMemo, useState } from 'react'
import { MAT_KIND } from '../reference/core'
import { chatTitle } from '../chats/model'
import { SCOPES, surname, trunc, TYPE_WORD } from './reference.js'
import { get, useData } from '../core'
import type { KbFolder, KbMentions, KbRef } from '../types'
import type { FileState } from './files'

interface MaterialMeta {kind:string, by?:string|null, year?:number|null}
type Suggestions = KbMentions & { folders: Array<KbFolder>, material_meta?:Record<string,MaterialMeta> }
export type RefKind = 'material' | 'wiki' | 'study' | 'folder' | 'chat' | 'file'
export interface Item {
  id: string
  type: RefKind
  title: string
  icon: string
  word: string
  sub: string
  short?: string
  readerAnchor?: string
  attachment?: boolean
  /** Given to this chat directly, outside the library. */
  file?: FileState
  block?: boolean
}
export interface Token { item: Item, start: number, label: string }

export const scopes = Object.fromEntries(SCOPES)
export const scopeNames = SCOPES.map(([key]) => key)
const labels = { material: 'Material', wiki: 'Wiki', study: 'Study', folder: 'Folder', chat: 'Chat', file: 'File' }
const icons = { material: 'file-text', wiki: 'book-open', study: 'layers', folder: 'folder-open', chat: 'message-circle', file: 'file-text' }

export function refItem(type: RefKind, id: string, title: string, sub?: string): Item {
  return { type, id, title, icon: icons[type], word: labels[type], sub: sub || labels[type] }
}

export function asMention(item: Item): KbRef {
  return { type: item.type === 'material' || item.type === 'chat' ? item.type : 'page', id: item.id, title: item.title.slice(0, 1000) }
}

function shortName(meta?: MaterialMeta) {
  const author = meta?.by && surname(meta.by)
  return author && meta?.year ? author + ' ' + meta.year : undefined
}

// Older messages keep the full title even when the field showed author and year.
// Resolve by material id. Never turn a coincidental @word into a different link.
export async function shortMaterialLabel(ref: KbRef) {
  const found = await get<Suggestions>('/kb/paper/mentions',{q:ref.title.slice(0,200),limit:12})
  const name = shortName(found.material_meta?.[ref.id])
  return name && tokenLabel(name)
}

export function usePause(value: string | null, delay = 95) {
  const [current, set] = useState(value ? null : value)
  useEffect(() => {
    if (!value) {return}
    const timer = window.setTimeout(() => set(value), delay)
    return () => clearTimeout(timer)
  }, [value, delay])
  return !value || current === value ? value : null
}

// Keep typing responsive. One bounded catalog lookup per pause, with no blocks or transcription text.
export function useSuggestions(query: string | null, limit = 12, chatId?:string, chain?:ReadonlyArray<string>) {
  const q = usePause(query?.trim().slice(0, 200) ?? null)
  const data = useData(q === null ? null : 'mentions:' + limit + ':' + q, async () => {
    return get<Suggestions>('/kb/paper/mentions', { q: q || undefined, limit })
  })
  // During pagination preserve the current rows and scroll offset for this query only.
  const [prior, remember] = useState<{q:string,result:Suggestions}>()
  if (q !== null && data.data && (prior?.q !== q || prior.result !== data.data)) {
    remember({q,result:data.data})
  }
  const found = data.data ?? (prior?.q === q ? prior.result : undefined)
  const items = useMemo(() => {
    if (!found) {return []}
    return [
      ...found.materials.map((r): Item => {
        const meta = found.material_meta?.[r.id]
        const item = refItem('material',r.id,r.title)
        if (!meta) {return item}
        const kind = meta.kind === 'text' ? 'note' : meta.kind === 'recording' ? 'audio' : meta.kind === 'video_link' ? 'video' : meta.kind
        const word = TYPE_WORD[kind] ?? (kind === 'docx' ? 'DOCX' : 'Doc')
        return {...item, icon:MAT_KIND[kind]?.[0] ?? item.icon, word,
          sub:[meta.by?.split(',')[0],meta.year].filter(Boolean).join(' · ') || word,
          short:shortName(meta)}
      }),
      ...found.pages.map(r => {
        const word = r.kind.charAt(0).toUpperCase() + r.kind.slice(1)
        if (r.kind === 'deck' || r.kind === 'test') {return { ...refItem('study', r.id, r.title, 'Study · ' + word), word }}
        return refItem('wiki', r.id, r.title, 'Wiki · ' + word)
      }),
      ...found.folders.map(r => refItem('folder', r.id, r.name, 'Folder · ' + r.material_count + (r.material_count === 1 ? ' material' : ' materials'))),
      ...found.chats.filter(r => r.id !== chatId && !chain?.includes(r.id)).map(r => refItem('chat', r.id, chatTitle(r.title))),
    ]
  }, [found,chatId,chain])
  return { items, loading: data.loading || (query !== null && q === null), error: data.error }
}

export function tokenLabel(title: string, length = 28) {
  const clean = title.replaceAll(/\s+/gu, ' ').trim()
  return '@' + trunc(clean,length)
}

// Track the exact occurrence. Re-typing a matching label never silently re-attaches a deleted source.
export function reconcile(previous: string, text: string, tokens: Array<Token>, caret = text.length) {
  if (!tokens.length || text === previous) {return tokens}
  let a = 0, end = previous.length
  const difference = text.length - previous.length
  while (a < Math.min(previous.length, text.length, caret) && previous[a] === text[a]) {a++}
  while (end > a && end + difference > a && previous[end - 1] === text[end + difference - 1]) {end--}
  return tokens.flatMap(t => t.start + t.label.length <= a ? [t] : t.start >= end ? [{ ...t, start: t.start + difference }] : [])
}

export function findMention(text: string, caret: number, tokens: Array<Token>) {
  const match = /(?:^|[\s(«"])@([^@\n]{0,32})$/u.exec(text.slice(Math.max(0, caret - 35), caret))
  const q = match?.[1]
  if (q === undefined || /\s{2}|^\s/u.test(q)) {return null}
  const at = caret - q.length - 1
  if (tokens.some(t => at >= t.start && at < t.start + t.label.length)) {return null}
  return { q, at }
}
