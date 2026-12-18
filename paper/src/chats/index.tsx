import { isPageHidden } from '../shared/visibility';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import Composer from '../composer'
import { api, go, Icon, invalidate, mark, notifyResult, report, send, toast, useIncrementalData, useRoute } from '../core'
import type { PaperChatChange } from '../../../electron/paperContract'
import { useTurnHandoff } from './activity'
import Catalog from './catalog'
import { chatPath, chatRequest, engineNames, readConversation } from './model';
import type { Conversation, Draft, Entry } from './model';
import { LiveText } from './stream'
import Thread from './thread'
import { PendingTurn } from './turn';
import type { Pending } from './turn';
import './style.css'

let handoff: { id: string; pending: Pending } | undefined

// Yield until the optimistic message gets a paint. Hidden windows can
// suspend animation frames, so delivery never depends on a visible tab.
function showSending() {
  if (isPageHidden()) {return Promise.resolve()}
  return new Promise<void>(resolve => {
    const frame = requestAnimationFrame(() => {
      window.clearTimeout(fallback)
      window.setTimeout(resolve, 0)
    })
    const fallback = window.setTimeout(() => {cancelAnimationFrame(frame); resolve()}, 48)
  })
}

function useUpdates(id: string | undefined, live: LiveText) {
  useEffect(() => {
    if (!id) {return}
    let disposed = false
    let liveTurn: string | undefined
    const release = api.onBbChanged?.((changed, update, changes?: ReadonlyArray<PaperChatChange>) => {
      if (disposed || changed !== id) {return}
      if (update) {
        live.push(update)
        // The watch can be installed after the first turn/started event.
        // Reconcile once, including after a reconnect, not once per token.
        if (liveTurn !== update.turnId) {invalidate('chats:thread:' + id, 'watch')}
        liveTurn = update.turnId
        return
      }
      // BB serves steps, state and plan together in one authorized snapshot.
      // SKAZ tool approvals and BB decisions have independent event sources.
      const source = changes ? 'watch' : undefined
      if (!changes || changes.some(change => change !== 'interactions' && change !== 'product')) {
        invalidate('chats:thread:' + id, source)
      }
      if (!changes || changes.includes('interactions')) {
        invalidate('chats:interactions:' + id, source)
      }
      if (!changes || changes.includes('product')) {
        invalidate('chats:product:' + id, source)
      }
    })
    void api.bbWatch?.(id).catch(report)
    return () => {
      disposed = true
      release?.()
      live.reset()
      void api.bbWatch?.(null).catch(() => undefined)
    }
  }, [id, live])
}

function Session({ id, conversation, entry, error, reload }: {
  id?: string; conversation?: Conversation; entry?: Entry; error: Error | null; reload: () => void
}) {
  const [live] = useState(() => new LiveText())
  const [pending, setPending] = useState<Pending | undefined>(() => id && handoff?.id === id ? handoff.pending : undefined)
  const [frozen, setFrozen] = useState(false)
  const mounted = useRef(true)
  const retained = useRef<{ fingerprint: string; requestId: string }>()
  const inflight = useRef(false)
  const stopAfterSend = useRef(false)
  const chat = conversation?.chat
  const writable = !!id && conversation?.source === 'bb' && !conversation.archived
  const tail = chat?.messages.at(-1)
  const last = tail?.id
  const acknowledged = pending && pending.previous !== last && tail?.role === 'user' && tail.state === 'done'
  const intermediate = writable && !frozen && !error && !conversation.retryMessageId &&
    chat?.state === 'idle' && !chat.waiting_for_user && (tail?.state === 'streaming' || acknowledged)
  const handoffActive = useTurnHandoff(intermediate ? last : undefined, reload)
  const busy = writable && (chat?.state === 'answering' || handoffActive)
  const currentLast = useRef(last)
  useLayoutEffect(() => { currentLast.current = last }, [last])
  const readOnly = !!id && (!conversation || conversation.archived || conversation.source === 'archive')
  // Only the foreground conversation has a watch. A cached answering
  // snapshot may already have completed while another tab was active.
  const resume = useRef(busy)
  useEffect(() => {
    if (resume.current) { resume.current = false; reload() }
  }, [reload])
  useLayoutEffect(() => { if (pending) {live.begin(pending)} }, [pending, live])
  useUpdates(writable ? id : undefined, live)
  useLayoutEffect(() => {
    mounted.current = true
    if (handoff?.id === id) {handoff = undefined}
    return () => { mounted.current = false }
  }, [id])
  // During the gap before the native user message arrives, keep the
  // optimistic row and leave the previous answer intact.
  if (conversation && pending && !handoffActive && (last !== pending.previous || chat?.waiting_for_user || error)) {
    setPending(undefined)
  }
  if (frozen && !busy && !pending) { setFrozen(false) }
  const priorBusy = useRef(busy)
  useEffect(() => {
    if (priorBusy.current !== busy) {
      if (!busy) {
        live.reset()
        const reply = chat?.messages.at(-1)
        if (!frozen && !chat?.waiting_for_user && reply?.role === 'assistant' && reply.state === 'done') {notifyResult()}
      }
      priorBusy.current = busy
      invalidate('chats:catalog')
      if (id) {
        invalidate('chats:queue:' + id)
        invalidate('chats:usage:' + id)
      }
    }
  }, [busy, id, live, chat, frozen])
  useEffect(() => {
    if (!id || !chat?.unread || conversation?.archived) {return}
    const update = writable ? chatRequest({ op: 'markRead', chatId: id }) : send('POST', chatPath(id) + '/read')
    void update.then(() => invalidate('chats:catalog')).catch(report)
  }, [id, chat?.unread, writable, conversation?.archived])
  const stop = useCallback(async () => {
    if ((!id && !inflight.current) || frozen) {return}
    const start = performance.now()
    live.freeze()
    setFrozen(true)
    requestAnimationFrame(() => { if (!isPageHidden()) {mark('P14', performance.now() - start)} })
    if (!id || (inflight.current && !busy)) {
      stopAfterSend.current = true
      return
    }
    try {
      await chatRequest({ op: 'stop', chatId: id })
      setPending(undefined)
      if (!busy) { live.reset(); setFrozen(false) }
      invalidate('chats')
    } catch (error_) { live.reset(); setFrozen(false); report(error_) }
  }, [id, frozen, busy, live])
  const handleStop = useCallback(() => { void stop() }, [stop])
  const submit = useCallback(async (draft: Draft) => {
    if (inflight.current) {throw new Error('Already sending a message.')}
    if (readOnly) {throw new Error('This chat is read-only.')}
    const agent = draft.providerId === 'acp-hermes-agent' ? engineNames.hermes :
      draft.providerId === 'acp-opencode' ? engineNames.opencode : engineNames.codex
    const progress: Pending = { text: draft.input.text, begin: performance.now(), started: Date.now(),
      previous: currentLast.current, agent, sending: true }
    const fingerprint = JSON.stringify(draft)
    const requestId = retained.current?.fingerprint === fingerprint ? retained.current.requestId : crypto.randomUUID()
    retained.current = { fingerprint, requestId }
    inflight.current = true
    stopAfterSend.current = false
    if (!busy) { setPending(progress); live.reset() }
    try {
      if (!busy) {await showSending()}
      const result = await chatRequest({ ...draft, op: 'send', chatId: id, requestId })
      if (result.kind !== 'sent') {throw new Error('The chat service did not accept the message.')}
      if (result.delivery === 'uncertain') {
        invalidate('chats')
        throw Object.assign(new Error('Delivery is unconfirmed. Retry the same draft to check its status.'), { retain: true })
      }
      retained.current = undefined
      if (stopAfterSend.current) {
        await chatRequest({ op: 'stop', chatId: result.chatId }).catch(report)
      }
      // An idle send is also queued while BB drains the prepared input.
      // Keep the work line until the official snapshot confirms a turn.
      const accepted = { ...progress, sending: false }
      if (stopAfterSend.current) {setPending(undefined)}
      else if (!busy && mounted.current && id === result.chatId) {
        setPending(previous => previous === progress ? accepted : previous)
      }
      if (mounted.current && id !== result.chatId) {
        if (!stopAfterSend.current) {handoff = { id: result.chatId, pending: accepted }}
        go('chats', { c: result.chatId })
      }
      invalidate('chats')
    } catch (error_) {
      if (error_ && typeof error_ === 'object' && 'retain' in error_ && !error_.retain) {retained.current = undefined}
      setPending(undefined)
      setFrozen(false)
      throw error_
    } finally { inflight.current = false }
  }, [id, busy, readOnly, live])

  if (id && error && !conversation) {return <div className="ch-col"><p role="alert">{error.message}</p>
    <button type="button" className="btn line" onClick={reload}>Retry</button></div>}
  if (conversation && entry && (conversation.archived || conversation.source === 'archive' || chat?.messages.length || busy || (pending && writable))) {
    const visible = handoffActive ? { ...conversation, chat: { ...conversation.chat, state: 'answering' as const } } : conversation
    return <Thread conversation={visible} entry={entry} onSend={submit} onStop={handleStop} frozen={frozen}
      live={live} pending={pending && pending.previous === last && !chat?.waiting_for_user ? pending : undefined} />
  }
  if (id && !conversation && !pending) {return <div className="ch-col" role="status">Loading chat…</div>}
  return <>
    <div style={{ display: pending ? 'none' : 'contents' }}>
      <Composer home chat={chat} adoptable={conversation?.source === 'adoptable'} busy={false} onSend={submit} onStop={handleStop} />
    </div>
    {pending && <div className="ch" data-head="shown">
      <div className="ch-scroll"><div className="ch-col"><PendingTurn pending={pending} frozen={frozen} onStop={handleStop} /></div></div>
      <div className="ch-dock">
        <button type="button" className="btn line sm" disabled={frozen} onClick={handleStop}><Icon name="square" />{frozen ? 'Stopping…' : 'Stop'}</button>
      </div>
    </div>}
  </>
}

function unchanged(previous: Conversation, next: Conversation) {
  const a = previous.chat
  const b = next.chat
  // Server metadata and state can change independently of the timeline.
  return previous.source === next.source && previous.archived === next.archived && previous.retryMessageId === next.retryMessageId &&
    a.cursor === b.cursor && a.state === b.state && a.waiting_for_user === b.waiting_for_user &&
    a.plan?.sourceSeq === b.plan?.sourceSeq && a.plan?.updated_at === b.plan?.updated_at &&
    a.plan?.turnId === b.plan?.turnId && a.plan?.ended === b.plan?.ended &&
    a.title === b.title && a.pinned === b.pinned && a.unread === b.unread && a.model === b.model && a.effort === b.effort
}

export default function Chats() {
  const { p } = useRoute()
  const id = p.c
  const { data, error, reload } = useIncrementalData<Conversation>(id ? 'chats:thread:' + id : null, async (previous, source) => {
    const start = performance.now()
    if (!id) { throw new Error('Missing chat.') }
    const result = await readConversation(id)
    if (result.chat.id !== id) {throw new Error('The requested conversation could not be verified.')}
    if (source === 'watch' && previous && unchanged(previous, result)) {return previous}
    if (result.chat.messages.length >= 300) {mark('P05', performance.now() - start)}
    return result
  })
  const current = useMemo<Entry | undefined>(() => data && {
    ...data.chat, archived: data.archived, legacy: data.source === 'archive',
  }, [data])
  useEffect(() => { if (data && error) {toast(error.message, 'error')} }, [data, error])
  return <>
    <Catalog current={current} />
    <Session key={id ?? 'home'} id={id} conversation={data} entry={current} error={error} reload={reload} />
  </>
}
