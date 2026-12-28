import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { finalMessage } from '../../../../frontend/src/api/bbPresentation'
import { canvasTurnId } from '../../../../frontend/src/api/bbCanvas'
import type { BbChatMessage } from '../../types'
import { Surface } from '.'
import { CanvasReader } from './document'
import type { Document } from './document'
import { splitCanvas } from './messages'
import { CanvasPreferences, preferenceKey } from './preferences'
import { Draft } from './schema'
import { canvasIdentity } from './state'
import type { Session } from './state'

type Turn = { chatId:string; turnId:string }
type View = Turn & { index:number; text:string }

/** A detached surface uses the same expressions, selected tabs, series and snapshot as Copy and Ask.
 * It has no focus, no visible DOM, no cached model content and no permission to change preferences. */
function restoredText(doc:Document, chatId:string, identity:string) {
  if (!doc.components.length || doc.issues.length) {return undefined}
  const session: Session = {edits:new Map(),views:new Map(),preferences:new CanvasPreferences(chatId,identity)}
  const root=createRoot(document.createElement('div'))
  try {
    flushSync(()=>root.render(<Surface doc={doc} session={session}/>))
    if (!session.edits.size && !session.views.size) {return undefined}
    return session.snapshot?.()
  } finally {root.unmount()}
}

export function restoreCanvasViews(
  id:string, history:ReadonlyArray<BbChatMessage>, pending:ReadonlyMap<string,string>, verified?:ReadonlyArray<Turn>,
) {
  const views:Array<View>=[]
  const allowed=verified && new Set(verified.map(t=>JSON.stringify([t.chatId,t.turnId])))
  for (const row of history) {
    if (row.role!=='assistant' || row.state!=='done') {continue}
    const message=finalMessage(row)
    const chatId=message.bbOriginChatId ?? id
    const turnId=canvasTurnId(message)
    if (allowed && !allowed.has(JSON.stringify([chatId,turnId]))) {continue}
    let index=0
    function collect(read:()=>Document) {
      const current=index++
      const identity=canvasIdentity({chatId,turnId},current)
      if (!pending.has(preferenceKey(chatId,identity))) {return}
      const text=restoredText(read(),chatId,identity)
      if (text) {views.push({chatId,turnId,index:current,text})}
    }
    for (const part of message.parts) {
      if (part.type==='answer_block' && (part.kind==='canvas' || part.block?.kind==='canvas')) {
        const block=part.block
        // Match the answer's numbering even when a broken surface cannot be restored.
        if (part.state!=='ready' || block?.kind!=='canvas') {index++;continue}
        collect(()=>{
          const draft=new Draft()
          draft.add(block.components)
          return {components:draft.tree(block.data_model ?? {}),data:block.data_model ?? {},issues:draft.issues}
        })
      } else if (part.type==='text') {
        for (const piece of splitCanvas(part.text)) {
          if (piece.kind==='canvas') {collect(()=>new CanvasReader().read(piece.body,piece.closed))}
        }
      }
    }
  }
  return views
}
