import { lazy, Suspense, useState } from 'react'
import { go, SelectionBar, toast } from '../core'
import { LoadingOverlay } from '../shared/AnimalLoader'
import { copy } from '../wiki/data'
import { DeletePages } from '../wiki/PageActions'
import type { SheetNode } from './data'

const NewDeck = lazy(() => import('../study/NewDeck'))
/** As many pages as the server accepts in one message and in one deck. */
const CHAT = 16, DECK = 50

/** What can be done with the selected pages at once. */
export function Picked({ pages, clear, gone }: { pages: ReadonlyArray<SheetNode>; clear: () => void; gone: (ids: Array<string>) => void }) {
  const [open, setOpen] = useState<'deck' | 'delete'>()
  const ids = pages.map(page => page.id), close = () => setOpen(undefined)
  const within = (name: string, most: number, act: () => void) => {
    if (ids.length > most) {toast(`A ${name} takes up to ${most} pages at once. You have ${ids.length}.`)} else {act()}
  }
  return <>
    <SelectionBar count={pages.length} onClose={clear}>
      <button type="button" className="btn ghost sm" onClick={() => within('chat', CHAT, () => go('chats', { p: ids.join(',') }))}>Ask</button>
      <button type="button" className="btn ghost sm" onClick={() => within('deck', DECK, () => setOpen('deck'))}>Make cards</button>
      <button type="button" className="btn ghost sm" onClick={() => void copy(pages.map(page => page.title).join('\n'))}>Copy</button>
      <button type="button" className="btn ghost sm" onClick={() => setOpen('delete')}>Delete</button>
    </SelectionBar>
    {open === 'deck' && <Suspense fallback={<LoadingOverlay />}><NewDeck pages={pages} onClose={close} /></Suspense>}
    {open === 'delete' && <DeletePages ids={ids} close={close} onDeleted={removed => {close(); gone(removed)}} />}
  </>
}
