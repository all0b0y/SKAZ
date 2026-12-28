import { isPageHidden } from '../shared/visibility';
import { openLibrary } from '../shared/library'
import { AnimalLoader } from '../shared/AnimalLoader'
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import Composer from '../composer'
import { api, go, Icon, invalidate, mark, notifyResult, report, send, toast, useIncrementalData, useRoute } from '../core'
import type { PaperChatChange } from '../../../electron/paperContract'
import { useTurnHandoff } from './activity'
import { useBeside, useOpenChat } from './beside'
import Catalog from './catalog'
import { ChatReadError, chatPath, chatRequest, chatTitle, engineNames, isDeleted, readConversation } from './model';
import type { Conversation, Draft, Entry } from './model';
import { OnlyCards } from './OnlyCards';
import { sameChatData } from './snapshot'
import { LiveText } from './stream'
import { beginTurnTiming } from './turnTiming'
import Thread from './thread'
import { PendingTurn } from './turn';
import type { Pending } from './turn';
import './style.css'

type Sending = Pending & { requestId: string; input: Draft['input'] }
let handoff: { id: string; pending: Sending } | undefined

const cancelledSend = () => Object.assign(new Error('Send cancelled.'), {retain:false, cancelled:true})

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

function useUpdates(id: string | undefined, live: LiveText, cursor?: number) {
  // Install once per open conversation. Advancing the cursor must not restart the stream.
  const seen = useRef(cursor)
  useLayoutEffect(() => { seen.current = cursor }, [cursor])
  useEffect(() => {
    if (!id) {return}
    let disposed = false
    let liveTurn: string | undefined
    const release = api.onBbChanged?.((changed, update, changes?: ReadonlyArray<PaperChatChange>) => {
      if (disposed || changed !== id || changes?.includes('background')) {return}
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
      if (!changes || changes.includes('state')) {invalidate('chats:queue:' + id, source)}
      if (!changes || changes.includes('interactions')) {
        invalidate('chats:interactions:' + id, source)
      }
      if (!changes || changes.includes('product')) {
        invalidate('chats:product:' + id, source)
      }
    })
    void api.bbWatch?.(id, seen.current).catch(report)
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
  const openChat = useOpenChat()
  const beside = useBeside()
  const [pending, setPending] = useState<Sending | undefined>(() => id && handoff?.id === id ? handoff.pending : undefined)
  const [frozen, setFrozen] = useState(false)
  const mounted = useRef(true)
  const retained = useRef<{ fingerprint: string; requestId: string }>()
  const inflight = useRef(false)
  const sendingRequest = useRef<string>()
  const stopAfterSend = useRef(false)
  const stopping = useRef(false)
  const chat = conversation?.chat
  const writable = !!id && conversation?.source === 'bb' && !conversation.archived
  const tail = chat?.messages.at(-1)
  const last = tail?.id
  const tailRequest = tail?.bbRequestId ?? tail?.bbAssistant?.requestId
  const received = pending && (tailRequest ? tailRequest === pending.requestId : !!last && pending.previous !== last)
  const acknowledged = received && tail?.role === 'user' && tail.state === 'done'
  const intermediate = writable && !frozen && !error && !conversation.retryMessageId &&
    chat?.state === 'idle' && !chat.waiting_for_user && (tail?.state === 'streaming' || acknowledged)
  const handoffActive = useTurnHandoff(intermediate ? last : undefined, reload)
  const busy = writable && (chat?.state === 'answering' || handoffActive)
  // A compaction keeps the agent busy, but nobody waits for its result as for an answer.
  const working = busy && !chat?.compacting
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
  useUpdates(writable ? id : undefined, live, chat?.cursor)
  useLayoutEffect(() => {
    mounted.current = true
    if (handoff?.id === id) {handoff = undefined}
    return () => { mounted.current = false }
  }, [id])
  // During the gap before the native user message arrives, keep the
  // optimistic row and leave the previous answer intact.
  if (conversation && pending && !handoffActive && (received || chat?.waiting_for_user || error || conversation.retryMessageId)) {
    setPending(undefined)
  }
  if (frozen && !working && !pending) { setFrozen(false) }
  const priorBusy = useRef(busy)
  const priorWorking = useRef(working)
  useEffect(() => {
    if (priorBusy.current !== busy || priorWorking.current !== working) {
      if (priorWorking.current && !working) {
        live.reset()
        const reply = chat?.messages.at(-1)
        if (!frozen && !chat?.waiting_for_user && reply?.role === 'assistant' && reply.state === 'done') {notifyResult()}
      }
      priorBusy.current = busy
      priorWorking.current = working
      invalidate('chats:catalog')
      if (id) {
        invalidate('chats:queue:' + id)
        invalidate('chats:usage:' + id)
      }
    }
  }, [busy, working, id, live, chat, frozen])
  useEffect(() => {
    if (!id || !chat?.unread || conversation?.archived) {return}
    const update = writable ? chatRequest({ op: 'markRead', chatId: id }) : send('POST', chatPath(id) + '/read')
    void update.then(() => invalidate('chats:catalog')).catch(report)
  }, [id, chat?.unread, writable, conversation?.archived])
  const stop = useCallback(async () => {
    if ((!id && !inflight.current) || frozen || stopping.current || stopAfterSend.current) {return}
    const start = performance.now()
    if (!chat?.compacting) {live.freeze()}
    setFrozen(true)
    requestAnimationFrame(() => { if (!isPageHidden()) {mark('P14', performance.now() - start)} })
    if (!id || (inflight.current && !busy)) {
      stopAfterSend.current = true
      // This message can still be waiting for BB to start. Do not wait for
      // delivery before telling main to release the matching reservation.
      const requestId = sendingRequest.current
      if (requestId) {
        // The send response decides whether the draft was delivered. If the
        // cancellation lost the race, submit() also stops that exact receipt.
        void chatRequest({op:'cancelSend', requestId}).catch(report)
      }
      return
    }
    stopping.current = true
    try {
      const requestId = chat?.compacting ? undefined : pending?.requestId ?? answeringRequest(chat?.messages)
      const stopped = await chatRequest({ op: 'stop', chatId: id, ...(requestId && {requestId}) })
      if (stopped.kind === 'sendCancelled') {
        live.reset()
        setFrozen(false)
        toast(document.documentElement.lang.startsWith('ru') ? 'Отправка отменена' : 'Send cancelled')
      } else if (stopped.kind !== 'done') {throw new Error('The agent did not confirm the stop.')}
      setPending(undefined)
      if (!busy) { live.reset(); setFrozen(false) }
      invalidate('chats')
    } catch (error_) { live.reset(); setFrozen(false); report(error_) }
    finally {stopping.current = false}
  }, [id, frozen, busy, live, pending, chat])
  const handleStop = useCallback(() => { void stop() }, [stop])
  const submit = useCallback(async (draft: Draft) => {
    if (inflight.current) {throw new Error('Already sending a message.')}
    if (readOnly) {throw new Error('This chat is read-only.')}
    const agent = draft.providerId === 'acp-hermes-agent' ? engineNames.hermes :
      draft.providerId === 'acp-opencode' ? engineNames.opencode : engineNames[draft.providerId ?? chat?.engine ?? 'codex']
    const { requestId: retryId, startedAt = Date.now(), libraryId = openLibrary(), ...payload } = draft
    const fingerprint = JSON.stringify(payload)
    const requestId = retryId ?? (retained.current?.fingerprint === fingerprint ? retained.current.requestId : crypto.randomUUID())
    const timing = beginTurnTiming(id, requestId, startedAt)
    const progress: Sending = { text: draft.input.text, input: draft.input, requestId, begin: performance.now(), started: startedAt,
      previous: currentLast.current, agent, sending: true }
    retained.current = { fingerprint, requestId }
    inflight.current = true
    stopAfterSend.current = false
    if (!busy) { setPending(progress); live.reset() }
    try {
      if (!busy) {await showSending()}
      if (stopAfterSend.current) {throw cancelledSend()}
      sendingRequest.current = requestId
      const result = await chatRequest({ ...payload, op: 'send', chatId: id, requestId, startedAt, ...(libraryId && {libraryId}) })
      sendingRequest.current = undefined
      if (result.kind === 'sendCancelled') {throw cancelledSend()}
      if (result.kind !== 'sent' || result.requestId !== requestId || !result.chatId || (id && id !== result.chatId) ||
        (result.delivery !== 'sent' && result.delivery !== 'queued')) {
        invalidate('chats')
        throw Object.assign(new Error('Delivery is unconfirmed. Retry the same draft to check its status.'), { retain: true })
      }
      retained.current = undefined
      if (stopAfterSend.current) {timing.cancel()}
      else {timing.accept(result.chatId, result.delivery === 'queued')}
      if (stopAfterSend.current) {
        // Only a confirmed withdrawal from the queue can restore the draft.
        // A failed stop must never duplicate a message already delivered.
        let withdrawn = false
        try {
          const stopped = await chatRequest({ op: 'stop', chatId: result.chatId, requestId })
          withdrawn = stopped.kind === 'sendCancelled'
          if (!withdrawn && stopped.kind !== 'done') {throw new Error('The agent did not confirm the stop.')}
        } catch (error_) {live.reset(); setFrozen(false); report(error_)}
        if (withdrawn) {throw cancelledSend()}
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
        openChat(result.chatId)
      }
      invalidate('chats')
    } catch (error_) {
      timing.cancel()
      if (stopAfterSend.current) {live.reset()}
      if (error_ && typeof error_ === 'object' && 'retain' in error_ && !error_.retain) {retained.current = undefined}
      setPending(undefined)
      setFrozen(false)
      throw error_
    } finally { sendingRequest.current = undefined; inflight.current = false; stopAfterSend.current = false }
  }, [id, busy, readOnly, live, chat?.engine, openChat])

  if (id && error && !conversation) {return <div className="ch-col"><p role="alert">{error.message}</p>
    <button type="button" className="btn line" onClick={reload}>Retry</button></div>}
  if (conversation && entry && (conversation.archived || conversation.source === 'archive' || chat?.messages.length || busy || (pending && writable))) {
    const visible = handoffActive ? { ...conversation, chat: { ...conversation.chat, state: 'answering' as const } } : conversation
    return <Thread conversation={visible} entry={entry} onSend={submit} onStop={handleStop} frozen={frozen}
      live={live} pending={pending && !received && !chat?.waiting_for_user ? pending : undefined} />
  }
  if (id && !conversation && !pending) {return <AnimalLoader size="page" label="Loading chat…"/>}
  const composer = <Composer home={!beside} chat={chat} adoptable={conversation?.source === 'adoptable'} busy={false} onSend={submit} onStop={handleStop} />
  const cards = beside?.cards?.map(card => <Fragment key={card.key}>{card.node}</Fragment>)
  return <>
    <div style={{ display: pending ? 'none' : 'contents' }}>
      {!beside ? composer : beside.empty ? beside.empty(composer) : <OnlyCards cards={beside.cards}>{beside.perch?.('idle')}{composer}</OnlyCards>}
    </div>
    {pending && <div className="ch">
      <div className="ch-scroll"><div className="ch-col">{cards}<PendingTurn pending={pending} frozen={frozen} /></div></div>
      <div className="ch-dock">
        {beside?.perch?.('think')}
        <button type="button" className="btn line sm" disabled={frozen} onClick={handleStop}><Icon name="square" />{frozen ? 'Stopping…' : 'Stop'}</button>
      </div>
    </div>}
  </>
}

function answeringRequest(messages: Conversation['chat']['messages'] = []) {
  let question: Conversation['chat']['messages'][number] | undefined
  for (let i = messages.length - 1; i >= 0; i--) {
    const row = messages[i]
    if (!row || row.bbOriginChatId || row.role === 'system') {continue}
    if (row.role === 'assistant') {
      return row.state === 'streaming' ? row.bbAssistant?.requestId ?? question?.bbRequestId : question?.bbRequestId
    }
    if (row.state === 'done') {question ??= row}
  }
  return question?.bbRequestId
}

function useConversation(id: string | undefined, moved: (nextId: string) => void) {
  const { data: response, error, reload } = useIncrementalData<Awaited<ReturnType<typeof readConversation>>>(id ? 'chats:thread:' + id : null, async (previous, source) => {
    const start = performance.now()
    if (!id) { throw new Error('Missing chat.') }
    const result = await readConversation(id)
    if (result.kind === 'redirect') {return result}
    if (result.chat.id !== id) {throw new Error('The requested conversation could not be verified.')}
    if (source === 'watch' && previous?.kind === 'snapshot' && sameChatData(previous, result)) {return previous}
    if (result.chat.messages.length >= 300) {mark('P05', performance.now() - start)}
    return result
  })
  const data = response?.kind === 'snapshot' ? response : undefined
  useEffect(() => {
    if (!id || response?.kind !== 'redirect') {return}
    moved(response.chatId)
    window.dispatchEvent(new CustomEvent('paper:continuation', {detail: {chatId: id, nextChatId: response.chatId}}))
  }, [id, response, moved])
  const current = useMemo<Entry | undefined>(() => data && {
    ...data.chat, archived: data.archived, legacy: data.source === 'archive',
  }, [data])
  useEffect(() => {
    if (error instanceof ChatReadError) {
      const timer = window.setTimeout(reload, 1000)
      return () => window.clearTimeout(timer)
    }
    if (data && error) {toast(error.message, 'error')}
  }, [data, error, reload])
  return { conversation: data, entry: current, error, reload }
}

export default function Chats() {
  const { p } = useRoute()
  const id = p.c
  const state = useConversation(id, useOpenChat())
  // A link from memory, a notification or a wiki page can lead to a conversation that lives in Explore.
  const elsewhere = state.conversation?.explore
  useEffect(() => {
    if (elsewhere) {go('explore', elsewhere.topicId ? { t: elsewhere.topicId } : { c: id })}
  }, [elsewhere, id])
  if (elsewhere) {return null}
  return <>
    <Catalog current={state.entry} routeId={id ?? ''} />
    <Session key={id ?? 'home'} id={id} {...state} />
  </>
}

/** A conversation that belongs to a place of its own: the window of Explore's agent or one of its topics. */
export function OwnChat({ id, moved, gone }: { id: string; moved: (nextId: string) => void; gone?: () => void }) {
  const { conversation, entry, error, reload } = useConversation(id, moved)
  // The window may remember a conversation that was deleted since. Any other failure keeps it and is shown with Retry.
  const failed = !!error && !conversation
  useEffect(() => {
    if (!failed || !gone) {return}
    let live = true
    void isDeleted(id).then(deleted => { if (live && deleted) {gone()} })
    return () => { live = false }
  }, [failed, gone, id])
  return <Session key={id} id={id} conversation={conversation} entry={entry} error={error} reload={reload} />
}

/** The same chat without the section around it. It stands beside a test, inside a BesideContext. */
export function SideChat({ id, kept, close }: { id?: string; kept: boolean; close: () => void }) {
  const openChat = useOpenChat()
  const { conversation, entry, error, reload } = useConversation(id, openChat)
  // The chat kept for this test can be deleted since. Start over instead of showing an error.
  const gone = kept && !!id && !!error && !conversation
  useEffect(() => { if (gone) {openChat()} }, [gone, openChat])
  return <>
    <header className="sc-head">
      <span className="t">{entry ? chatTitle(entry.title) : 'New chat'}</span>
      {id && <>
        <button type="button" className="ib sm" data-tip="New chat" data-tip-pos="below" aria-label="New chat beside the test" onClick={() => openChat()}><Icon name="square-pen" /></button>
        <button type="button" className="ib sm" data-tip="Open in Chats" data-tip-pos="below" aria-label="Open in Chats" onClick={() => go('chats', { c: id })}><Icon name="arrow-up-right" /></button>
      </>}
      <button type="button" className="ib sm" data-tip="Close chat" data-tip-pos="below" aria-label="Close chat" onClick={close}><Icon name="x" /></button>
    </header>
    <div className="sc-body">
      <Session key={id ?? 'home'} id={id} conversation={conversation} entry={entry} error={gone ? null : error} reload={reload} />
    </div>
  </>
}
