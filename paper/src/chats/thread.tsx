import { Fragment, memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useChatPapers } from '../explore/ChatPapers'
import { AnimalLoader } from '../shared/AnimalLoader'
import { openLibrary } from '../shared/library'
import Composer from '../composer'
import { textMessage } from '../composer/drafts'
import type { OpenQuestion } from '../composer'
import { isEngine, modelName } from '../composer/models'
import { Icon, invalidate, Popover, report, toast } from '../core'
import type { BbChatMessage } from '../types'
import { Queue, Selection, showQuote, WebGrant } from './controls'
import { needsAnswer, useDecisions } from './decisions'
import { productsByTurn, UNASSIGNED_TURN, UnassignedOperations } from './undo'
import { useBeside } from './beside'
import { ChangeDialog, ExportDialog, Overview } from './dialogs'
import { FindBar, useHistory } from './history'
import { Compaction, compactionsOf } from './compaction'
import { archiveConversation, asTurns, capability, chatRequest, engineNames, turnOrigin } from './model';
import type { Conversation, Draft, Entry, Turn } from './model';
import type { LiveText } from './stream'
import { PendingTurn, TurnView } from './turn';
import type { Pending } from './turn';

type Props = {
  conversation: Conversation; entry: Entry; pending?: Pending; live: LiveText; frozen: boolean
  onSend: (draft: Draft) => Promise<void>; onStop: () => void
}

type DockProps = Pick<Props, 'onSend' | 'onStop'> & {
  chat: Conversation['chat']; busy: boolean; question?: OpenQuestion
}
function ProviderBoundary({engine, model}: Pick<BbChatMessage,'engine'|'model'>) {
  const title = engine ? 'Continued with ' + engineNames[engine] : 'Conversation continued'
  const known = model?.trim()
  const display = known && engine && isEngine(engine) ? modelName(engine,{id:known,displayName:known}) : known
  const label = display ? title + ' · ' + display : title
  return <div className="ch-continuation t-meta" role="separator" aria-label={label}>{label}</div>
}

// The editor consumes the model, plan and controls. Timeline fragments and
// progress timestamps must not recreate its callbacks, queue, or text field.
const ChatComposer = memo(function ChatComposer({chat, busy, onSend, onStop, question}: DockProps) {
  return <Composer chat={chat} home={false} busy={busy} onStop={onStop} question={question}
    queue={<Queue key={chat.id} id={chat.id} idle={!busy} compacting={!!chat.compacting} />} onSend={onSend} />
}, (previous, next) => {
  const a = previous.chat
  const b = next.chat
  return previous.question === next.question && previous.busy === next.busy && previous.onStop === next.onStop && previous.onSend === next.onSend &&
    a.id === b.id && a.engine === b.engine && a.model === b.model && a.effort === b.effort &&
    a.compacting === b.compacting && a.canCompact === b.canCompact &&
    a.waiting_for_user === b.waiting_for_user && a.plan?.sourceSeq === b.plan?.sourceSeq && a.plan?.updated_at === b.plan?.updated_at &&
    a.plan?.turnId === b.plan?.turnId && a.plan?.ended === b.plan?.ended &&
    (previous.busy || a.messages.at(-1)?.state === b.messages.at(-1)?.state)
})

/** Which of SKAZ's own tools the last answer has used, and how far each of them is. */
function ownSteps(turn: Turn | undefined, live: boolean) {
  return turn?.answers.flatMap(row => row.parts.flatMap(part =>
    part.type === 'tool' && part.name.includes('skaz_') ? [part.name + ':' + (part.status === 'running' && !live ? 'stopped' : part.status)] : [])).join(' ') ?? ''
}

export default function Thread({ conversation, entry, live, pending, frozen, onSend, onStop }: Props) {
  const { chat, archived, retryMessageId } = conversation
  const writable = !archived && conversation.source === 'bb'
  const beside = useBeside()
  const [find, setFind] = useState(false)
  const [scan, setScan] = useState(false)
  const [overview, setOverview] = useState(false)
  const [dialog, setDialog] = useState<'export' | 'rename' | 'delete'>()
  const [menu, setMenu] = useState<HTMLElement>()
  const [pinTarget, setPinTarget] = useState<string>()
  const delivering = useRef(false)
  const [working, setWorking] = useState(false)
  const history = useHistory(conversation, (find && scan) || overview || !!pinTarget)
  const { setFollowing, screen: threadScreen } = history
  useEffect(() => {
    if (!pinTarget) {return}
    setFollowing(false)
    if (!showQuote(threadScreen, pinTarget)) {
      if (history.hasOlder && !history.failure) {return}
      toast(history.failure || 'This quoted answer is unavailable.')
    }
    setPinTarget(undefined)
  }, [pinTarget, history.messages, history.hasOlder, history.failure, threadScreen, setFollowing])
  const submit = useCallback((draft: Draft) => {
    setFollowing(true)
    return onSend(draft)
  }, [setFollowing, onSend])
  const turns = useMemo(() => asTurns(history.messages), [history.messages])
  const { decisions, questions, error, dismiss, questionId } = useDecisions(conversation.source === 'adoptable' ? undefined : chat.id, chat.chainIds, history.messages)
  const products = useMemo(() => productsByTurn(turns, decisions.product), [turns, decisions.product])
  const waiting = writable && needsAnswer(decisions)
  const answering = writable && (chat.state === 'answering' || !!chat.waiting_for_user || waiting)
  const papers = useChatPapers(chat.id, turns, decisions?.product.some(item =>
    item.status === 'allowed' && !!item.webSearch?.science) ?? false, answering)
  const locked = !!pending || answering || working
  const waitingId = writable && !error && !pending && !frozen && !working && !chat.compacting ? questionId : undefined
  const openQuestion = useMemo<OpenQuestion | undefined>(() => waitingId ? {
    id:waitingId,
    async answer(text) {
      const cancel = live.waitForResume(chat.engine)
      try {
        const result = await capability({op:'product.answer', chatId:chat.id, interactionId:waitingId, text})
        if (result.kind === 'message' && result.text?.trim()) {cancel(); return result}
        if (result.kind !== 'ok') {throw new Error('The question could not be answered.')}
        dismiss(waitingId)
        invalidate('chats')
        return result
      } catch (error_) {cancel(); throw error_}
    },
  } : undefined, [waitingId, live, chat.engine, chat.id, dismiss])
  const libraryId = openLibrary()
  const sendMessage = useCallback(async (text: string, requestId?: string) => {
    if (openLibrary() !== libraryId) {throw new Error('The active library changed.')}
    if (!writable || pending || working) {throw new Error('This chat is busy or read-only.')}
    await submit({...textMessage(text), ...(requestId && {requestId})})
  }, [writable, pending, working, submit, libraryId])
  const followUp = useCallback((value: string) => sendMessage('Answer to the question: ' + value), [sendMessage])
  const id = chat.id
  useEffect(() => {
    function key(e: KeyboardEvent) {
      if (e.defaultPrevented || !(e.metaKey || e.ctrlKey) || e.code !== 'KeyF' || document.querySelector('.scrim')) {return}
      e.preventDefault()
      setFind(true)
      setFollowing(false)
      threadScreen.current?.querySelector<HTMLInputElement>('.ch-find input')?.select()
    }
    document.addEventListener('keydown', key)
    return () => document.removeEventListener('keydown', key)
  }, [setFollowing, threadScreen])
  useEffect(() => {
    window.dispatchEvent(new CustomEvent('paper:waiting', { detail: waiting }))
    return () => { window.dispatchEvent(new CustomEvent('paper:waiting', { detail: false })) }
  }, [waiting])
  function toggleFind() {
    setMenu(undefined)
    const sc = history.scroll.current
    setFollowing(!!(find && sc && sc.scrollHeight - sc.scrollTop - sc.clientHeight < 48))
    setFind(!find)
    setScan(false)
  }
  async function archive() {
    setMenu(undefined)
    setWorking(true)
    try {
      await archiveConversation(entry, archived)
      invalidate('chats')
    } catch (error_) { report(error_) } finally { setWorking(false) }
  }
  const last = turns.at(-1)
  const stepped = beside?.stepped
  const steps = stepped ? ownSteps(last, answering) : ''
  useEffect(() => { stepped?.(steps) }, [stepped, steps])
  const awaitingFirstTurn = last && !!turnOrigin(last) && turnOrigin(last) !== id
  async function retry() {
    if (locked || !writable || !retryMessageId || delivering.current) {return}
    delivering.current = true
    setWorking(true)
    try {
      const reply = await chatRequest({ op: 'retry', chatId: id, messageId: retryMessageId })
      if (reply.kind !== 'done' || !reply.delivery) {throw new Error('Delivery unconfirmed. Check the message before retrying.')}
      if (reply.delivery === 'queued') {toast('Message queued')}
      invalidate('chats')
    } catch (error_) { report(error_) } finally { delivering.current = false; setWorking(false) }
  }
  const count = turns.length
  const times = turns.map(turn => Date.parse(turn.question?.created_at ?? turn.answers[0]?.created_at ?? ''))
  // While earlier messages are not loaded, neither is the place of an earlier card.
  const cards = beside?.cards?.filter(card => !history.hasOlder || !(card.at < (times[0] ?? 0)))
  const cardsAt = (index: number, inside = false) => cards?.filter(card => {
    // A step of an answer waits until its own message is on the page.
    if (inside !== !!card.inside || (inside && pending && card.at >= pending.started)) {return false}
    const later = times.findIndex(time => card.at < time)
    return (later === -1 ? count : later) === index
  }).map(card => <Fragment key={card.key}>{card.node}</Fragment>)
  const stepsAt = (index: number) => {
    const found = cardsAt(index + 1, true)
    return found?.length ? found : undefined
  }
  const open = (name: 'export' | 'rename' | 'delete') => { setMenu(undefined); setDialog(name) }
  const controls = <>
    <button type="button" className="ib" data-tip="More" data-tip-pos="below" aria-label="More" aria-haspopup="menu"
      onClick={e => setMenu(menu ? undefined : e.currentTarget)}><Icon name="ellipsis" /></button>
    {menu && <Popover anchor={menu} onClose={() => setMenu(undefined)} align="end" role="menu" label="Chat actions">
      <button type="button" className="mi" onClick={toggleFind}><Icon name="search" /><span className="t">Find in chat</span><kbd>⌘F</kbd></button>
      {count > 0 && <button type="button" className="mi" onClick={() => { setMenu(undefined); setOverview(!overview) }}>
        <Icon name="align-left" /><span className="t">Chat overview</span></button>}
      <button type="button" className="mi" onClick={() => open('export')}><Icon name="share" /><span className="t">Export</span></button>
      {!archived && <button type="button" className="mi" onClick={() => open('rename')}><Icon name="pencil" /><span className="t">Rename</span></button>}
      <div className="hr" />
      <button type="button" className="mi" disabled={locked} onClick={() => void archive()}>
        <Icon name={archived ? 'archive-restore' : 'archive'} /><span className="t">{archived ? 'Restore chat' : 'Archive chat'}</span></button>
      <button type="button" className="mi danger" disabled={locked} onClick={() => open('delete')}>
        <Icon name="trash-2" /><span className="t">Delete permanently</span></button>
    </Popover>}
  </>
  return <div className="ch" ref={threadScreen}>
    {/* The tab and the sidebar already show the chat's title. */}
    <header className="ch-head">
      <h2 className="vh">{chat.title}</h2>
      {writable && <WebGrant id={id} />}
      {find && <FindBar scroll={history.scroll} revision={history.messages.length} onScan={setScan}
        loading={scan && history.hasOlder && !history.failure} onClose={toggleFind} />}
      {/* Beside a test the panel has its own header. The other actions stay in Chats. */}
      {!beside && controls}
    </header>
    <div className="ch-scroll" ref={history.scroll} onScroll={history.onScroll} onKeyDown={history.keyScroll}
      onFocus={e => { if (e.target.closest('.q53:not([data-live])')) {setFollowing(false)} }}>
      <div className="ch-col">
        {history.failure ? <button type="button" className="btn line sm" onClick={history.retry}>Retry · {history.failure}</button>
          : history.hasOlder && <div className="t-meta" role="status">
            {history.loadingOlder && !overview && !(find && scan) && <AnimalLoader size="icon"/>} Earlier messages</div>}
        {turns.map((turn, index) => {
          const owner = turnOrigin(turn) ?? id
          const previous = turns[index - 1]
          const boundary = previous && (turnOrigin(previous) ?? id) !== owner
          const latest = turn === last && owner === id && !pending
          const question = turn.question
          const firstAnswer = turn.answers[0]
          const engine = firstAnswer?.engine ?? question?.engine ?? (owner === id ? chat.engine : null)
          const model = firstAnswer?.model ?? question?.model ?? null
          const product = products.get(turn.id)
          const resolved = decisions.resolved.filter(r => turn.answers.some(m => m.id === r.part.messageId))
          const hasDecisions = latest || product || resolved.length
          return <Fragment key={owner + '/' + turn.id}>
          {cardsAt(index)}
          {boundary && <ProviderBoundary engine={engine} model={model} />}
          <TurnView turn={turn} index={index} steps={stepsAt(index)} last={latest} chatId={id} engine={engine ?? chat.engine}
            papers={papers.get(turn.id)} plan={latest ? chat.plan : undefined} retryFailed={latest && !!retryMessageId}
            legacy={conversation.source === 'archive'}
            onStop={latest && writable ? onStop : undefined}
            writable={writable} live={latest && answering && !chat.compacting ? live : undefined} frozen={latest && frozen} waiting={latest && waiting}
            questions={questions.get(turn.answers.at(-1)?.id ?? '')}
            followUp={latest && writable && !locked ? followUp : undefined}
            sendMessage={latest && writable ? sendMessage : undefined}
            pendingDecisions={latest && writable ? decisions : undefined}
            decisions={hasDecisions ? { native: latest ? decisions.native : [], resolved, product: product ?? [] } : undefined}
            retry={latest && writable && !locked && retryMessageId ? () => void retry() : undefined} />
          {compactionsOf(turn).map(item => <Compaction key={item.id} item={item} />)}
          </Fragment>
        })}
        {cardsAt(count)}
        <UnassignedOperations items={products.get(UNASSIGNED_TURN) ?? []} chatId={id} writable={writable}
          resolved={decisions.resolved.filter(item => !item.part.messageId)} />
        {awaitingFirstTurn && <ProviderBoundary engine={chat.engine} model={chat.model} />}
        {pending && <PendingTurn pending={pending} frozen={frozen} onStop={onStop} />}
        {(!last || awaitingFirstTurn) && !pending && answering && !chat.compacting && <TurnView turn={{ id: 'initial', answers: [] }} index={count} last writable chatId={id} engine={chat.engine}
          onStop={onStop} plan={chat.plan}
          live={live} frozen={frozen} waiting={waiting} pendingDecisions={decisions} decisions={decisions} sendMessage={sendMessage} />}
        {(waiting || (writable && chat.waiting_for_user)) && error && <button type="button" className="btn line sm" onClick={() => invalidate('chats')}>Retry · {error.message}</button>}
      </div>
    </div>
    <div className="ch-rail" aria-label="Answers" hidden={count < 2} ref={history.rail}>
      {count > 1 && turns.map((turn, index) => <button type="button" key={turn.id} className="ch-dot" aria-label={'Answer ' + (index + 1)}
        onClick={() => history.jump(index)}><i /></button>)}
    </div>
    <div ref={history.dock} className="ch-dock" data-compact={writable ? 'false' : undefined} data-away="false"
      onFocus={e => { if (writable) {e.currentTarget.dataset.compact = 'false'} }}
      onClick={e => {
        if ([...e.currentTarget.querySelectorAll('.cmp-latest')].some(button => e.nativeEvent.composedPath().includes(button))) {history.jump()}
        else if (writable) {e.currentTarget.dataset.compact = 'false'}
      }}>
      {beside?.perch?.(chat.compacting ? 'pack' : waiting || chat.waiting_for_user ? 'ask' : answering || pending ? 'think' : 'idle')}
      {archived ? <div className="arch">
        <Icon name="archive" /><span className="t"><b>This chat is archived</b><small>It stays in search. Restore it to keep asking.</small></span>
        <button type="button" className="btn ghost sm" onClick={() => setDialog('delete')}>Delete</button>
        <button type="button" className="btn fill sm" disabled={working} onClick={() => void archive()}><Icon name="archive-restore" />Restore</button>
      </div> : !writable ? <div className="arch"><Icon name="archive" /><span className="t"><b>This chat is read-only</b></span></div>
        : <ChatComposer chat={chat} busy={answering || !!pending} question={openQuestion} onStop={onStop} onSend={submit} />}
    </div>
    {overview && <Overview conversation={{ ...conversation, chat: { ...chat, messages: history.messages } }}
      loading={history.hasOlder && !history.failure} onClose={() => setOverview(false)} />}
    {dialog === 'export' && <ExportDialog entry={entry} onClose={() => setDialog(undefined)} />}
    {(dialog === 'rename' || dialog === 'delete') && <ChangeDialog kind={dialog} rows={[entry]} onClose={() => setDialog(undefined)} />}
    <Selection key={String(writable)} chatId={id} screen={threadScreen} readOnly={!writable} onSeek={setPinTarget} />
  </div>
}
