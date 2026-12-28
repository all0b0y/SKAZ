import { useEffect, useRef, useState } from 'react'
import { go, Icon, invalidate, report, toast } from '../core'
import type { BbProductInteraction, BbResolvedApproval } from '../types'
import { capability } from './model'
import type { Turn } from './model'

// Only an exact permission ID links a product record to an answer. BB may
// provide just the chat's product list. Keep those in the existing last trace.
export const UNASSIGNED_TURN = Symbol('conversation operations')

const localId = (origin: string | undefined, id: string) => JSON.stringify([origin, id])

export function productsByTurn(turns: ReadonlyArray<Turn>, product: ReadonlyArray<BbProductInteraction>) {
  const byTurn = new Map<string | typeof UNASSIGNED_TURN, Array<BbProductInteraction>>()
  if (!product.length) {return byTurn}
  const requests = new Map<string, string>()
  const owners = new Map<string, string>()
  for (const turn of turns) {
    const question = turn.question
    if (question?.bbRequestId) {requests.set(localId(question.bbOriginChatId, question.bbRequestId), turn.id)}
    for (const answer of turn.answers) {
      if (answer.bbAssistant?.requestId) {requests.set(localId(answer.bbOriginChatId, answer.bbAssistant.requestId), turn.id)}
      for (const part of answer.parts) {
        if (part.type === 'permission' || part.type === 'web_search') {owners.set(localId(answer.bbOriginChatId, part.id), turn.id)}
      }
    }
  }
  for (const item of product) {
    if (item.status === 'pending') {continue}
    const id = owners.get(localId(item.originChatId, item.id))
      ?? (item.requestId && requests.get(localId(item.originChatId, item.requestId)) || UNASSIGNED_TURN)
    const rows = byTurn.get(id)
    if (rows) {rows.push(item)}
    else {byTurn.set(id, [item])}
  }
  return byTurn
}

export function canUndo(item: BbProductInteraction) {
  return !item.originChatId && (item.kind === 'wiki_edit' || item.kind === 'me_edit') &&
    item.status === 'allowed' && item.effect === 'applied' && item.undoable
}

/** A skill or connection the agent added after the user's decision. */
export function isSetup(item: BbProductInteraction) {
  return item.kind === 'mcp_connect' || item.kind === 'skill_install'
}

export function openSetup(item: BbProductInteraction) {
  go('settings', item.kind === 'mcp_connect' ? {tab:'skills',tt:'mcp',row:'connections'} : {tab:'skills',tt:'skills',row:'installed'})
}

export function changeLabel(item: BbProductInteraction) {
  if (item.kind === 'mcp_connect') {return 'App connected'}
  if (item.kind === 'skill_install') {return 'Skill installed'}
  if (item.kind === 'me_edit') {return 'Me updated'}
  return item.wiki ? { create: 'Page created', edit: 'Page changed', rename: 'Page renamed', delete: 'Page deleted' }[item.wiki.action]
    : 'Page changed'
}

function refreshChange(item: BbProductInteraction) {
  // Graph cards and connections are cached under wiki: too.
  if (item.kind === 'me_edit') {invalidate('settings:me'); return}
  if (isSetup(item)) {invalidate('settings:skills'); return}
  invalidate('wiki')
  window.dispatchEvent(new Event('paper:wiki-changed'))
}

// The toast and history can both be visible while an undo is in flight.
const pending = new Set<string>()
async function undo(chatId: string, item: BbProductInteraction) {
  const key = chatId + ':' + item.id
  if (pending.has(key)) {return}
  pending.add(key)
  try {
    const reply = await capability({ op: 'product.undo', chatId, interactionId: item.id })
    if (reply.kind !== 'ok') {throw new Error('Couldn’t undo this change.')}
    invalidate('chats')
    refreshChange(item)
    toast('Undone', 'ok')
  } catch (error) {report(error)} finally {pending.delete(key)}
}

export function UndoButton({ chatId, item }: { chatId: string; item: BbProductInteraction }) {
  const [busy, setBusy] = useState(false)
  return <button type="button" className="btn ghost sm" disabled={busy} onClick={() => {
    setBusy(true)
    void undo(chatId, item).finally(() => setBusy(false))
  }}>Undo</button>
}

export function useChangeNotice(chatId: string | undefined, product: ReadonlyArray<BbProductInteraction> | undefined) {
  const previous = useRef<{ chatId: string; applied: Set<string> }>()
  useEffect(() => {
    if (!chatId || previous.current?.chatId !== chatId) {previous.current = undefined}
    if (!chatId || !product) {return}
    const prior = previous.current
    const applied = product.filter(item => canUndo(item) ||
      ((isSetup(item) || item.wikiFix) && !item.originChatId && item.effect === 'applied'))
    previous.current = { chatId, applied: new Set(applied.map(item => item.id)) }
    // First read includes the history from previous sessions. Only announce
    // newly applied effects, never the earlier permission decision.
    if (prior?.chatId !== chatId) {return}
    const changes = applied.filter(item => !prior.applied.has(item.id))
    for (const item of changes) {refreshChange(item)}
    const latest = changes.find(item => isSetup(item) || canUndo(item))
    if (latest) {toast(changeLabel(latest), 'ok', isSetup(latest) ? { label: 'Settings', onClick: () => openSetup(latest) }
      : { label: 'Undo', onClick: () => undo(chatId, latest) })}
  }, [chatId, product])
}

export function UnassignedOperations({items, resolved, chatId, writable}: {
  items?: ReadonlyArray<BbProductInteraction>; resolved?: ReadonlyArray<BbResolvedApproval>; chatId:string; writable:boolean
}) {
  if (!items?.length && !resolved?.length) {return null}
  return <details className="work-unlinked">
    <summary className="chat-disclosure"><Icon name="chevron-right" size={14}/>
      <span>Earlier activity without a linked message · {(items?.length ?? 0)+(resolved?.length ?? 0)}</span></summary>
    <ul>{items?.map(item => <li key={localId(item.originChatId,item.id)}>
      {item.title} · {item.effect === 'failed' ? 'Failed' : item.status}
      {writable && canUndo(item) && <UndoButton chatId={chatId} item={item}/>}
    </li>)}
    {resolved?.map(({part,decision}) => <li key={part.id}>{part.reason ?? 'Agent permission'} · {decision === 'deny' ? 'Denied' : 'Allowed once'}</li>)}</ul>
  </details>
}
