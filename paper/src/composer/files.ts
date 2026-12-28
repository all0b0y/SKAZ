import { api, invalidate, go, toast } from '../core'
import type { ChatFile } from '../types'
import type { DraftStore } from './drafts'
import { refItem } from './references'
import type { Item } from './references'

export type FileState = {kind: ChatFile['kind']; size: number; state: 'loading' | 'ready' | 'failed'; reason?: string}
const AT_ONCE = 3
export const PICTURE = /\.(?:png|jpe?g|webp|heic|heif|gif|bmp|tiff?)$/i
// A message shows its files at once. Their names come back from the library a moment later.
const names = new Map<string, string>()
export const fileName = (id: string) => names.get(id)
export const isChatFile = (id: string) => /^file-[0-9a-f]{32}$/u.test(id)
export const loadingFile = (item: Item) => item.file?.state === 'loading'
export const failedFile = (item: Item) => item.file?.state === 'failed'

/** A file that was still being read when the app closed has no saved copy. */
export function restoreFile(item: Item): Item {
  return item.file && loadingFile(item) ? {...item, file:{...item.file, state:'failed', reason:'Attach this file again.'}} : item
}

function fileItem(file: File): Item {
  const kind = file.type.startsWith('image/') || PICTURE.test(file.name) ? 'picture' : 'document'
  return {...refItem('file', 'new-' + crypto.randomUUID(), file.name), icon: kind === 'picture' ? 'image' : 'file-text',
    attachment:true, file:{kind, size:file.size, state:'loading'}}
}

/** Show every file at once, then read them. The agent gets them with the next message, the library does not. */
export async function addFiles(store: DraftStore, files: ReadonlyArray<File>) {
  await store.load()
  const rows = files.map(file => ({file, item: fileItem(file)}))
  store.edit(old => ({...old, refs:[...old.refs, ...rows.map(row => row.item)], textOnly:false}))
  const put = (id: string, next: Item) => store.edit(old => {
    if (!old.refs.some(ref => ref.id === id)) {return old}
    // The same file twice is one attachment.
    const twice = next.id !== id && old.refs.some(ref => ref.id === next.id)
    return {...old, refs: twice ? old.refs.filter(ref => ref.id !== id) : old.refs.map(ref => ref.id === id ? next : ref)}
  })
  const queue = rows[Symbol.iterator]()
  async function work() {
    for (const {file, item} of queue) {
      const result = await (api.chatFiles?.add(file) ?? Promise.resolve({ok:false as const, detail:'Files can’t be attached in this window.'}))
        .catch((error: unknown) => ({ok:false as const, detail: error instanceof Error ? error.message : 'This file could not be read.'}))
      const state: FileState = {kind:item.file?.kind ?? 'document', size:file.size, state:'ready'}
      if (result.ok) {names.set(result.file.id, file.name)}
      put(item.id, result.ok ? {...item, id:result.file.id, file:{...state, kind:result.file.kind}}
        : {...item, file:{...state, state:'failed', reason:result.detail}})
    }
  }
  await Promise.all(Array.from({length: Math.min(AT_ONCE, rows.length)}, work))
}

export async function saveFile(id: string) {
  const saved = await api.chatFiles?.save(id)
  if (!saved?.ok) {throw new Error(saved?.detail ?? 'This file could not be saved.')}
  invalidate('materials')
  toast('Saved to «Inbox»', 'ok', {label:'Open', onClick:() => go('materials', {m:saved.id})})
}

// Small pictures are kept while the window is open. Their ids name the content, so they never go stale.
const pictures = new Map<string, Promise<string | null>>()
export function filePicture(id: string) {
  const known = pictures.get(id)
  if (known) {return known}
  if (!api.chatFiles) {return Promise.resolve(null)}
  const next: Promise<string | null> = api.chatFiles.picture(id).then(bytes =>
    bytes && URL.createObjectURL(new Blob([bytes.slice()], {type:'image/png'}))).catch(() => {
    if (pictures.get(id) === next) {pictures.delete(id)}
    return null
  })
  pictures.set(id, next)
  if (pictures.size > 128) {
    const oldest = pictures.keys().next().value
    if (oldest) {
      void pictures.get(oldest)?.then(url => {if (url) {URL.revokeObjectURL(url)}})
      pictures.delete(oldest)
    }
  }
  return next
}
