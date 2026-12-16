import { KIND } from './reference'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { PaperQuestion } from '../../../electron/paperContract'
import { Icon, invalidate, mark, report, useData, useIncrementalData } from '../core'
import type {
  BbCapabilityRequest, BbCapabilityResponse, BbNativeAnswer, BbNativeInteraction, BbProductInteraction, BbResolvedApproval,
} from '../types'
import { capability } from './model'
import { useChangeNotice } from './undo'
import { WikiChange, wikiTitle, wikiVerb } from './WikiChange'
import type { FollowUp } from './question'

export type Decisions = {
  native: ReadonlyArray<BbNativeInteraction>
  resolved: ReadonlyArray<BbResolvedApproval>
  product: ReadonlyArray<BbProductInteraction>
}

type InteractionHistory = Extract<BbCapabilityResponse, { kind: 'interactions' }> & { questions?: ReadonlyArray<PaperQuestion> }

async function readInteractions(chatId: string, previous?: InteractionHistory): Promise<InteractionHistory> {
  const cursor = previous?.throughSeq
  const reply = await capability({ op: 'interactions.list', chatId, ...(cursor && {afterSeq: cursor}) })
  if (reply.kind !== 'interactions') {throw new Error('Can’t read agent decisions.')}
  const next: InteractionHistory = reply
  if (!previous || !cursor) {return next}
  // BB returns the entire live set but only the new history. Never merge
  // pending decisions, even when reading the optional event history failed.
  const resolved = new Map(previous.resolved?.map(item => [item.part.id, item]))
  for (const row of next.resolved ?? []) {resolved.delete(row.part.id)}
  const questions = new Map(previous.questions?.map(item => [item.id, item]))
  for (const row of next.questions ?? []) {questions.set(row.id, row)}
  return {...next, throughSeq: next.throughSeq ?? cursor, resolved: [...next.resolved ?? [], ...resolved.values()],
    questions: [...questions.values()]}
}

export function useDecisions(chatId: string | undefined) {
  const native = useIncrementalData<InteractionHistory>(chatId ? 'chats:interactions:' + chatId : null, async previous => {
    if (!chatId) { throw new Error('Missing chat.') }
    return readInteractions(chatId, previous)
  })
  const product = useData(chatId ? 'chats:product:' + chatId : null, async () => {
    if (!chatId) { throw new Error('Missing chat.') }
    const reply = await capability({ op: 'product.list', chatId })
    if (reply.kind !== 'product') {throw new Error('Can’t read chat permissions.')}
    return reply
  })
  useChangeNotice(chatId, product.data?.interactions)
  const questions = useMemo(() => {
    const byMessage = new Map<string, Array<PaperQuestion>>()
    for (const q of native.data?.questions ?? []) {
      const current = byMessage.get(q.messageId)
      if (current) {current.push(q)}
      else {byMessage.set(q.messageId, [q])}
    }
    return byMessage
  }, [native.data])
  return {
    questions,
    decisions: { native: native.data?.interactions ?? [], resolved: native.data?.resolved ?? [],
      product: product.data?.interactions ?? [] },
    error: native.error ?? product.error,
  }
}

const titles = {
  command: 'Run a command?', file_change: 'Change a file?', tool_use: 'Use a tool?',
  plan: 'Approve the plan?', permission_grant: 'Give access?',
}
type Approval = Extract<BbNativeInteraction, { kind: 'approval' }>
type Question = Extract<BbNativeInteraction | BbProductInteraction, { kind: 'question' }>
type Commit = (request: BbCapabilityRequest) => void

export function needsAnswer(decisions: Decisions) {
  return decisions.native.length > 0 || decisions.product.some(item =>
    item.status === 'pending' && (item.kind !== 'question' || !item.late))
}

function ApprovalCard({ item, chatId, commit, disabled }: {
  item: Approval | Exclude<BbProductInteraction, Question>; chatId: string; commit: Commit; disabled: boolean
}) {
  const native = item.kind === 'approval'
  const wiki = native ? undefined : item.wiki
  const title = native ? titles[item.subject] : wiki ? wikiTitle(wiki, item.title) : item.title
  const kind = native ? ({ command: 'command', file_change: 'file', tool_use: 'tool', plan: 'plan',
    permission_grant: 'grant' } as const)[item.subject] : 'tool'
  const card = KIND[kind]
  const command = native && item.subject === 'command'
  const reason = native ? item.reason : item.wikiFix?.reason
  const fix = !native && item.wikiFix
  const buttons = item.decisions
  return <div className="perm perm--act" role="group" aria-label={title} data-kind={kind} data-live="">
    <div className="perm__main">
      <div className="perm__eyebrow"><span className="perm__live" aria-hidden="true" />{card.eyebrow}</div>
      <b className="perm__title">{title}</b>
      {reason && <p className="perm__why">{reason}</p>}
      {fix ? <div className="ap53__diff">
        <div className="ap53__ln" data-m="del"><i aria-hidden="true">−</i><del>{fix.before}</del></div>
        <div className="ap53__ln" data-m="add"><i aria-hidden="true">+</i><ins>{fix.after}</ins></div>
      </div> : !native && item.wiki ? <WikiChange card={item.wiki} title={item.title}/> : item.detail && <div className={'perm__query ' + (command ? 'ap53__cmd' : 'ap53__tool')}>
        {command && <span className="ap53__ps" aria-hidden="true">$</span>}<span style={{ whiteSpace: 'pre-wrap' }}>{item.detail}</span>
      </div>}
      {!native && item.webSearch?.query && item.webSearch.query !== item.detail && <div className="perm__query">{item.webSearch.query}</div>}
      {native && item.note && <small className="perm__note">{item.note}</small>}
    </div>
    <div className="perm__acts">
      {[...buttons].sort((a, b) => Number(b === 'deny') - Number(a === 'deny') || Number(b === 'allow_chat') - Number(a === 'allow_chat')).map(d => {
        const deny = d === 'deny'
        const chat = d === 'allow_chat'
        const choose = () => {
          if (native && (d === 'allow_once' || deny)) {commit({ op: 'interactions.resolve', chatId, interactionId: item.id, decision: d })}
          if (!native && d !== 'allow_once') {commit({ op: 'product.decide', chatId, interactionId: item.id, decision: d })}
        }
        const action = deny ? 'deny' : chat ? 'chat' : 'once'
        // A provider can offer a stricter one-use grant than the mock card.
        // Never translate that into broad consent for the whole chat.
        const row = card.acts.find(option => option[0] === action) ?? KIND.tool.acts.find(option => option[0] === action)
        if (!row) {return null}
        const [value, label, style, key] = row
        return <button type="button" key={d} disabled={disabled} onClick={choose} className={'btn ' + style + ' sm'}
          data-act="perm" data-v={value} data-decision={action}>
          {action === 'once' && wiki ? wikiVerb[wiki.action] : label}{key && <kbd>{key}</kbd>}
        </button>
      })}
    </div>
  </div>
}

function QuestionCard({ item, chatId, agent, commit, disabled }: {
  item: Question; chatId: string; agent: string; commit: Commit; disabled: boolean
}) {
  const [values, setValues] = useState<Record<string, BbNativeAnswer>>({})
  const direct = item.questions.length === 1 && !item.questions[0]?.multiSelect
  const valid = item.questions.every(q => !q.required || values[q.id]?.selected.length || values[q.id]?.freeText?.trim())
  const late = 'late' in item && item.late
  function answer(answers: Array<BbNativeAnswer>) {
    if (disabled) {return}
    if (!('late' in item)) {
      commit({ op: 'interactions.answer', chatId, interactionId: item.id, answers })
      return
    }
    const choice = answers[0]
    const text = choice?.freeText?.trim()
    const selected = choice?.selected[0]
    if (text) {commit({op:'product.answer', chatId, interactionId:item.id, text})}
    else if (selected !== undefined) {
      commit({op:'product.answer', chatId, interactionId:item.id, optionIndex:Number(selected)})
    }
  }
  return <form onSubmit={e => { e.preventDefault(); if (valid) {answer(Object.values(values))} }}>
    {item.questions.map(q => {
      const current = values[q.id]
      const selected = current?.selected ?? []
      function pick(value: string) {
        const next = q.multiSelect ? selected.includes(value) ? selected.filter(v => v !== value) : [...selected, value] : [value]
        const choice = { questionId: q.id, selected: next }
        if (direct) {answer([choice])}
        else {setValues({ ...values, [q.id]: choice })}
      }
      return <section className="q53" tabIndex={0} key={q.id} onKeyDown={event => {
        if (event.target !== event.currentTarget || event.repeat || event.nativeEvent.isComposing ||
          event.metaKey || event.altKey || event.ctrlKey || disabled || !/^[1-9]$/.test(event.key)) { return }
        const option = q.options[Number(event.key) - 1]
        if (option) {
          event.preventDefault()
          event.stopPropagation()
          pick(option.value)
        }
      }} aria-label={agent + ' asks ' + q.prompt} data-live={late ? undefined : ''}>
        {late ? <div className="q53__eyebrow">{agent} asked · your pick goes to {agent} as a new message</div>
          : <div className="q53__eyebrow is-live"><span className="perm__live" aria-hidden="true" />{agent} is waiting for your answer</div>}
        <b className="q53__title">{q.prompt}</b>
        <ol className="q53__opts" aria-label="Options">{q.options.map((o, index) => <li key={o.value}>
          <button type="button" className="q53__opt" disabled={disabled} aria-pressed={selected.includes(o.value)}
            aria-keyshortcuts={String(index + 1)} onClick={() => pick(o.value)}>
            <kbd className="q53__n">{selected.includes(o.value) ? <Icon name="check" /> : index + 1}</kbd>
            <span className="q53__t"><span className="q53__l">{o.label}</span>{o.description && <span className="q53__d">{o.description}</span>}</span>
          </button>
        </li>)}</ol>
        {q.allowFreeText && <label className="q53__other"><Icon name="pencil" />
          <input type="text" disabled={disabled} placeholder="Other answer…" aria-label="Other answer" maxLength={2000}
            value={current?.freeText ?? ''} onChange={e => setValues({ ...values,
              [q.id]: { questionId: q.id, selected: [], freeText: e.target.value },
            })} /><kbd>↵</kbd></label>}
        {q.options.length > 1 && <p className="q53__hint">1–{q.options.length} to pick · {late ? 'your next message also answers it' : 'the agent waits'}</p>}
      </section>
    })}
    <button className="btn fill sm" type="submit" hidden={direct} disabled={disabled || !valid}>Send</button>
  </form>
}

export function Requests({ decisions, chatId, agent, onDecision, sendMessage }: {
  decisions: Decisions; chatId: string; agent: string; onDecision: () => (() => void) | undefined
  sendMessage?: FollowUp
}) {
  const [sending, setSending] = useState(false)
  const [handled, setHandled] = useState<Array<string>>([])
  const holder = useRef<HTMLDivElement>(null)
  const pending = [...decisions.native, ...decisions.product.filter(item => item.status === 'pending')]
    .filter(item => !handled.includes(item.id))
  async function commit(request: BbCapabilityRequest) {
    if (sending || !('interactionId' in request)) {return}
    const began = performance.now()
    const source = pending.find(item => item.id === request.interactionId)
    const cancel = source && 'late' in source && source.late ? undefined : onDecision()
    setSending(true)
    try {
      const response = await capability(request)
      if (response.kind === 'message') {
        cancel?.()
        if (!sendMessage) {throw new Error('This chat is busy or read-only.')}
        await sendMessage(response.text)
      }
      mark('P15', performance.now() - began)
      setHandled(old => [...old, request.interactionId])
      invalidate('chats')
      if (request.op === 'product.decide') {invalidate('wiki')}
    } catch (error) { cancel?.(); report(error) } finally { setSending(false) }
  }
  useEffect(() => {
    if (!pending.length || sending) {return}
    function key(e: KeyboardEvent) {
      if (e.defaultPrevented || e.repeat || e.isComposing || e.ctrlKey || e.metaKey || e.altKey) {return}
      const target = document.activeElement ?? document.body
      if (target.closest('.q53') || document.querySelector('[role="dialog"], [role="menu"], .pop') || target.closest('button,input,textarea,[contenteditable=true],.pl53-in')) {return}
      const group = holder.current?.firstElementChild
      const selector = e.key === 'Enter' ? '[data-decision="once"]' : e.key.toLowerCase() === 'n' ? '[data-decision="deny"]'
        : /^[1-9]$/.test(e.key) ? '[aria-keyshortcuts="' + e.key + '"]' : ''
      const button = selector && group?.querySelector<HTMLButtonElement>(selector)
      if (!button || button.disabled) {return}
      e.preventDefault()
      e.stopPropagation()
      button.click()
    }
    document.addEventListener('keydown', key, true)
    return () => document.removeEventListener('keydown', key, true)
  }, [pending.length, sending])
  if (!pending.length) {return null}
  return <div ref={holder} className="th__ask">
    {pending.map(item => item.kind === 'question'
      ? <QuestionCard key={item.id} item={item} chatId={chatId} agent={agent} disabled={sending} commit={request => void commit(request)} />
      : <ApprovalCard key={item.id} item={item} chatId={chatId} disabled={sending} commit={request => void commit(request)} />)}
  </div>
}
