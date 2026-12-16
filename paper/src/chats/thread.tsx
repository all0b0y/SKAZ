import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useChatPapers } from '../explore/ChatPapers'
import Composer from '../composer'
import { go, Icon, invalidate, Popover, report } from '../core'
import type { BbChatMessage } from '../types'
import { replaceEditedTab } from './catalog'
import { Queue, Selection, WebGrant } from './controls'
import { needsAnswer, useDecisions } from './decisions'
import { productsByTurn } from './undo'
import { ChangeDialog, ExportDialog, Overview } from './dialogs'
import { editedInput, editNotice, inputForCopy } from './edit'
import { FindBar, useHistory } from './history'
import { archiveConversation, asTurns, chatRequest, day, forkForEdit, textOf } from './model';
import type { Conversation, Draft, Entry } from './model';
import type { LiveText } from './stream'
import { PendingTurn, TurnView } from './turn';
import type { Pending } from './turn';
import { ChatActions } from './reference'

type Props = {
  conversation: Conversation; entry: Entry; pending?: Pending; live: LiveText; frozen: boolean
  onSend: (draft: Draft) => Promise<void>; onStop: () => void
}

type DockProps = Pick<Props, 'onSend' | 'onStop'> & {
  chat: Conversation['chat']; busy: boolean
}
// The editor consumes the model, plan and controls. Timeline fragments and
// progress timestamps must not recreate its callbacks, queue, or text field.
const ChatComposer = memo(function ChatComposer({chat, busy, onSend, onStop}: DockProps) {
  return <Composer chat={chat} home={false} busy={busy} onStop={onStop}
    queue={<Queue key={chat.id} id={chat.id} idle={!busy} />} onSend={onSend} />
}, (previous, next) => {
  const a = previous.chat
  const b = next.chat
  return previous.busy === next.busy && previous.onStop === next.onStop && previous.onSend === next.onSend &&
    a.id === b.id && a.engine === b.engine && a.model === b.model && a.effort === b.effort &&
    a.waiting_for_user === b.waiting_for_user && a.plan?.sourceSeq === b.plan?.sourceSeq && a.plan?.updated_at === b.plan?.updated_at &&
    a.plan?.turnId === b.plan?.turnId && a.plan?.ended === b.plan?.ended &&
    (previous.busy || (a.messages.at(-1)?.state === 'cancelled') === (b.messages.at(-1)?.state === 'cancelled'))
})

export default function Thread({ conversation, entry, live, pending, frozen, onSend, onStop }: Props) {
  const { chat, archived, retryMessageId } = conversation
  const writable = !archived && conversation.source === 'bb'
  const [find, setFind] = useState(false)
  const [scan, setScan] = useState(false)
  const [overview, setOverview] = useState(false)
  const [dialog, setDialog] = useState<'export' | 'delete'>()
  const [menu, setMenu] = useState<HTMLElement>()
  const [edit, setEdit] = useState<{ question: BbChatMessage; text: string; error?: string; forked?: boolean }>()
  const [working, setWorking] = useState(false)
  const history = useHistory(conversation, (find && scan) || overview)
  const { setFollowing, screen: threadScreen } = history
  const submit = useCallback((draft: Draft) => {
    setFollowing(true)
    return onSend(draft)
  }, [setFollowing, onSend])
  const turns = useMemo(() => asTurns(history.messages), [history.messages])
  const { decisions, questions, error } = useDecisions(conversation.source === 'bb' ? chat.id : undefined)
  const products = useMemo(() => productsByTurn(turns, decisions.product), [turns, decisions.product])
  const waiting = needsAnswer(decisions)
  const answering = writable && (chat.state === 'answering' || !!chat.waiting_for_user || waiting)
  const papers = useChatPapers(chat.id, turns, decisions?.product.some(item =>
    item.status === 'allowed' && !!item.webSearch?.science) ?? false, answering)
  const locked = !!pending || answering || working
  const sendMessage = useCallback(async (text: string) => {
    if (!writable || pending || working || edit) {throw new Error('This chat is busy or read-only.')}
    await submit({ input: { text, attachments: [], mentions: [], quotes: [] }, context: {} })
  }, [writable, pending, working, edit, submit])
  const followUp = useCallback((value: string) => sendMessage('Answer to the question: ' + value), [sendMessage])
  const mounted = useRef(true)
  const id = chat.id
  useLayoutEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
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
    setFollowing(false)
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
  function editLast() {
    if (edit || !last?.question || !writable || locked) {return}
    setEdit({ question: last.question, text: textOf(last.question) })
  }
  async function retry() {
    if (locked) {return}
    if (!retryMessageId) { editLast(); return }
    setWorking(true)
    try {
      await chatRequest({ op: 'retry', chatId: id, messageId: retryMessageId })
      invalidate('chats')
    } catch (error_) { report(error_) } finally { setWorking(false) }
  }
  async function sendEdit() {
    if (!edit || edit.forked || !writable || locked || (!edit.text.trim() && !edit.question.input?.attachments.length)) {return}
    const question = last?.question
    if (!question || question.id !== edit.question.id || JSON.stringify(question.input) !== JSON.stringify(edit.question.input)) {
      setEdit({ ...edit, error: 'The question changed. Check the latest message before editing again.' })
      return
    }
    setWorking(true)
    let target: string | undefined
    try {
      const prepared = await editedInput(chat, question, edit.text.trim(), history.messages)
      if (!mounted.current) {return}
      // BB only accepts immutable native turns. Fork at the preceding answer
      // when available, otherwise include the initial question as context.
      target = await forkForEdit(id, turns.at(-2)?.answers.at(-1)?.id ?? question.id)
      if (!mounted.current) {return}
      const input = await inputForCopy(chat, target, prepared)
      if (!mounted.current) {return}
      const requestId = crypto.randomUUID()
      const result = await chatRequest({ op: 'send', requestId, chatId: target, input, context: {} })
      if (result.kind !== 'sent' || result.chatId !== target || result.requestId !== requestId ||
        (result.delivery !== 'sent' && result.delivery !== 'queued')) {
        throw new Error('Delivery is unconfirmed. Check the edited chat before sending again.')
      }
      // Only a matching delivery receipt permits archiving. Once sent, an
      // archive error must never leave the user with a second Send action.
      try {
        await archiveConversation(entry)
      } catch {
        report('The edit was sent, but the original chat could not be archived.')
      }
      if (mounted.current) {go('chats', { c: target })}
      replaceEditedTab(id, target)
      invalidate('chats:thread:' + id)
    } catch (error_) {
      // Navigating with a plain prompt would drop the structured draft.
      const reason = error_ instanceof Error ? error_.message : 'Couldn’t send the edited question.'
      if (mounted.current) {setEdit({ ...edit, error: reason, forked: !!target })}
    } finally {
      if (target) {invalidate('chats:catalog')}
      setWorking(false)
    }
  }

  const count = turns.length
  const meta = day(chat.updated_at) + (count ? ' · ' + count + (history.hasOlder ? '+' : '') + (count === 1 ? ' answer' : ' answers') : '')
  const controls = <>
    <button type="button" className="ib" data-tip="More" data-tip-pos="below" aria-label="More" aria-haspopup="menu"
      onClick={e => setMenu(menu ? undefined : e.currentTarget)}><Icon name="ellipsis" /></button>
    {menu && <Popover anchor={menu} onClose={() => setMenu(undefined)} align="end" role="menu" label="Chat actions">
      <button type="button" className="mi" onClick={toggleFind}><Icon name="search" /><span className="t">Find in chat</span><kbd>⌘F</kbd></button>
      <button type="button" className="mi" onClick={() => { setMenu(undefined); setDialog('export') }}><Icon name="share" /><span className="t">Export</span></button>
      <div className="hr" />
      <button type="button" className="mi" disabled={locked} onClick={() => void archive()}>
        <Icon name={archived ? 'archive-restore' : 'archive'} /><span className="t">{archived ? 'Restore chat' : 'Archive chat'}</span></button>
      <button type="button" className="mi danger" disabled={locked} onClick={() => { setMenu(undefined); setDialog('delete') }}>
        <Icon name="trash-2" /><span className="t">Delete permanently</span></button>
    </Popover>}
  </>
  return <div className="ch" data-head="shown" ref={threadScreen}>
    <header className="ch-head" onFocus={e => { if (e.currentTarget.parentElement) {e.currentTarget.parentElement.dataset.head = 'shown'} }}>
      <div className="ch-head__t"><h2>{chat.title}</h2><span className="ch-meta">{meta}{writable && <WebGrant id={id} />}</span></div>
      {!archived && count > 0 && <ChatActions find={toggleFind} overview={() => setOverview(!overview)}
        exportChat={() => setDialog('export')} />}
      {controls}
    </header>
    {find && <FindBar scroll={history.scroll} revision={history.messages.length} onScan={setScan}
      loading={scan && history.hasOlder} onClose={toggleFind} />}
    <div className="ch-scroll" ref={history.scroll} onScroll={history.onScroll} onKeyDown={history.keyScroll}
      onFocus={e => { if (e.target.closest('.q53:not([data-live])')) {setFollowing(false)} }}>
      <div className="ch-col">
        {history.failure ? <button type="button" className="btn line sm" onClick={history.retry}>Retry · {history.failure}</button>
          : history.hasOlder ? <div className="t-meta" role="status">Earlier messages</div>
            : <header className="ch-hero">
              <h1 className="t-poster">{chat.title}</h1>
              <div className="ch-meta">{meta}{archived && <span className="st" data-tone="warn"><Icon name="archive" />Archived</span>}</div>
            </header>}
        {turns.map((turn, index) => {
          const latest = turn === last && !pending
          const product = products.get(turn.id)
          const hasDecisions = latest || product || decisions.resolved.some(r => turn.answers.some(m => m.id === r.part.messageId))
          return <TurnView key={turn.id} turn={turn} index={index} last={latest} chatId={id} engine={chat.engine}
            papers={papers.get(turn.id)} plan={latest ? chat.plan : undefined} retryFailed={latest && !!retryMessageId}
            legacy={conversation.source === 'archive'}
            onStop={latest && writable ? onStop : undefined}
            writable={writable} live={latest && answering ? live : undefined} frozen={latest && frozen} waiting={latest && waiting}
            questions={questions.get(turn.answers.at(-1)?.id ?? '')}
            followUp={latest && writable && !locked && !edit ? followUp : undefined}
            sendMessage={latest && writable ? sendMessage : undefined}
            decisions={hasDecisions ? { ...decisions, product: product ?? [] } : undefined}
            edit={latest && writable && !locked ? editLast : undefined}
            retry={latest && writable && !locked && (turn.question || retryMessageId) ? () => void retry() : undefined} />
        })}
        {pending && <PendingTurn pending={pending} frozen={frozen} onStop={onStop} />}
        {!last && !pending && answering && <TurnView turn={{ id: 'initial', answers: [] }} index={0} last writable chatId={id} engine={chat.engine}
          onStop={onStop} plan={chat.plan}
          live={live} frozen={frozen} waiting={waiting} decisions={decisions} sendMessage={sendMessage} />}
        {(waiting || chat.waiting_for_user) && error && <button type="button" className="btn line sm" onClick={() => invalidate('chats')}>Retry · {error.message}</button>}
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
      {archived ? <div className="arch">
        <Icon name="archive" /><span className="t"><b>This chat is archived</b><small>It stays in search. Restore it to keep asking.</small></span>
        <button type="button" className="btn ghost sm" onClick={() => setDialog('delete')}>Delete</button>
        <button type="button" className="btn fill sm" disabled={working} onClick={() => void archive()}><Icon name="archive-restore" />Restore</button>
      </div> : !writable ? <div className="arch"><Icon name="archive" /><span className="t"><b>This chat is read-only</b></span></div>
        : <>
          {edit && <form className="edit" onSubmit={e => { e.preventDefault(); void sendEdit() }}>
            <textarea autoFocus aria-label="Edit message" aria-describedby="edit-info" readOnly={working} value={edit.text}
              onChange={e => setEdit({ ...edit, text: e.target.value, error: edit.forked ? edit.error : undefined })}
              onKeyDown={e => { if (e.key === 'Escape' && !working) {setEdit(undefined)} }} />
            {edit.error && <div role="alert" className="t-meta">{edit.error}{edit.forked && ' Your draft is still here.'}</div>}
            <div className="edit__foot"><span id="edit-info">{editNotice(edit.question.input)}</span>
              <button type="button" className="btn ghost sm" data-act="edit-cancel" disabled={working} onClick={() => setEdit(undefined)}>Cancel</button>
              <button type="submit" className="btn fill sm" data-act="edit-send"
                disabled={locked || edit.forked || (!edit.text.trim() && !edit.question.input?.attachments.length)}>Send</button>
            </div>
          </form>}
          <ChatComposer chat={chat} busy={answering || !!pending} onStop={onStop} onSend={submit} />
        </>}
    </div>
    {overview && <Overview conversation={{ ...conversation, chat: { ...chat, messages: history.messages } }}
      loading={history.hasOlder} onClose={() => setOverview(false)} />}
    {dialog === 'export' && <ExportDialog entry={entry} onClose={() => setDialog(undefined)} />}
    {dialog === 'delete' && <ChangeDialog kind="delete" rows={[entry]} onClose={() => setDialog(undefined)} />}
    {writable && <Selection chatId={id} screen={threadScreen} />}
  </div>
}
