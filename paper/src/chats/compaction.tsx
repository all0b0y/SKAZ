import { useState } from 'react'
import type { CSSProperties } from 'react'
import { Icon, invalidate, report, toast } from '../core'
import type { BbCompaction } from '../types'
import { chatRequest } from './model'
import type { BbTurn } from '../../../frontend/src/api/bbTurns'

/** Reasons that are not failures: there is nothing to do, or something else comes first. */
const calm = new Set(['BB_NOTHING_TO_COMPACT', 'BB_CHAT_WAITING', 'BB_QUEUE_WAITING', 'BB_COMPACT_UNAVAILABLE'])

export async function compactChat(chatId: string) {
  try {
    const reply = await chatRequest({ op: 'compact', chatId })
    if (reply.kind !== 'done') {throw new Error('Could not compact this chat. Try again.')}
    if (reply.delivery === 'queued') {toast('Will compact after this answer')}
    invalidate('chats:thread:' + chatId)
  } catch (error) {
    if (error instanceof Error && 'code' in error && calm.has(String(error.code))) {toast(error.message)}
    else {report(error)}
  }
}

export const compactionsOf = ({ question, answers }: BbTurn) =>
  [question, ...answers].flatMap(message => message?.bbCompactions ?? [])

// Small squares that gather into a tight block. Fixed offsets: a refresh must not restart them.
const spread = (n: number) => {const value = Math.sin(n * 127.1) * 43_758.5453; return value - Math.floor(value)}
const squares = Array.from({ length: 28 }, (_, i): CSSProperties & Record<`--${string}`, string> => ({
  '--x': ((spread(i + 5) - .5) * 92).toFixed(1) + 'px', '--y': ((spread(i + 44) - .5) * 20).toFixed(1) + 'px',
  '--w': (spread(i + 90) * .5).toFixed(2) + 's', '--o': (1 - spread(i + 90) * .5).toFixed(2),
}))
const block = <span className="cpk__c" aria-hidden="true">{squares.map((style, i) => <i key={i} style={style}/>)}</span>

function wording({ state, auto, from, to, error }: BbCompaction) {
  if (state === 'failed') {return { title: 'Could not compact the chat', note: (error ? error + ' ' : '') + 'The agent still reads the whole conversation.' }}
  if (state === 'stopped') {return { title: 'Compacting stopped', note: 'The agent still reads the whole conversation.' }}
  if (state === 'skipped') {return { title: 'Nothing to compact yet', note: 'The conversation is still short enough to read in full.' }}
  const size = from === undefined ? '' : to === undefined ? ` · was ${from}%` : ` · ${from}% → ${to}%`
  return { title: (auto ? 'Compacted by itself' : 'Compacted') + size,
    note: 'The agent now reads a short summary instead of everything above. Your messages stay on this page.' }
}

/** One quiet line where the agent's memory of the conversation was shortened. */
export function Compaction({ item }: { item: BbCompaction }) {
  const [open, expand] = useState(false)
  if (item.state === 'running') {
    return <div className="cpk" data-state="running" role="status"><span className="cpk__h">{block}<span>Compacting earlier messages…</span></span></div>
  }
  const { title, note } = wording(item)
  return <div className="cpk" data-state={item.state}>
    <button type="button" className="cpk__h" aria-expanded={open} onClick={() => expand(!open)}>{block}<span>{title}</span><Icon name="chevron-down"/></button>
    {open && <p className="cpk__b">{note}</p>}
  </div>
}
