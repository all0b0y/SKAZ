import { isPageHidden } from '../shared/visibility';
import { AnswerActions, clock, TAGS, WorkMark } from './reference'
import { tokenLabel } from '../composer/references'
import { Fragment, memo, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { go, Icon, mark, openReader, report } from '../core'
import { useClockTick, useStepLabel } from './activity'
import type { BbChatMessage, BbChatSnapshot, KbMessagePart } from '../types'
import { Answer, AnswerSources, WebLinks } from './answer'
import { Requests } from './decisions';
import { ClosedQuestion } from './question'
import type { FollowUp } from './question'
import type { PaperQuestion } from '../../../electron/paperContract'
import type { Decisions } from './decisions';
import { linkTo } from './dialogs'
import { copy, engineNames, textOf } from './model';
import type { Turn } from './model';
import { StreamingText } from './stream';
import type { LiveText } from './stream';

function duration(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  return clock(seconds)
}

function Clock({ started }: { started: number }) {
  const time = useRef<HTMLSpanElement>(null)
  useClockTick(true, now => {
    const node = time.current
    if (!node) {return}
    const seconds = Math.max(0, Math.floor((now - started) / 1000))
    const text = Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0')
    if (!node.firstChild) {node.textContent = text}
    else if (node.firstChild.nodeValue !== text) {node.firstChild.nodeValue = text}
  })
  return <span ref={time} className="th__time tnum" />
}

function useStartStatus(active: boolean, started: number, answered?: () => boolean) {
  const [status, setStatus] = useState<'starting' | 'slow' | 'writing'>('starting')
  useClockTick(active && status !== 'writing', now => {
    if (answered?.()) {setStatus('writing')}
    else if (now - started >= 10_000) {setStatus('slow')}
  })
  return status
}

function LiveLine({ step, agent, sending, started, status }: {
  step?: string; agent?: string; sending?: boolean; started: number; status: ReturnType<typeof useStartStatus>
}) {
  const label = useStepLabel(step)
  const text = status === 'writing' ? 'Working' : status === 'slow' && agent ? agent + ' hasn’t answered yet' :
    sending ? 'Sending' : agent ? 'Starting ' + agent : 'Starting'
  return <>
    <WorkMark />
    <span className="th__label">{label ?? text}</span>
    {(!sending || status === 'slow') && <><span className="dot-sep">·</span><Clock started={started} /></>}
  </>
}

type Step = { icon: string; label: string; state: 'run' | 'ok' | 'error' | 'stopped'; tag?: string; note?: string;
  ms?: number | null; command?: string; open?: () => void }

function stepsFor(parts: Array<KbMessagePart>, live: boolean): Array<Step> {
  const rows: Array<Step> = []
  for (const part of parts) {
    if (part.type === 'tool') {
      const target = part.target
      const icon = part.name === 'search' ? 'search' : part.name === 'command' ? 'terminal' :
        part.name === 'reasoning' ? 'sparkle' : part.name.includes('file') ? 'file-text' : 'wrench'
      const state = part.status === 'running' && live ? 'run' : part.status === 'error' ? 'error' : part.status === 'stopped' ? 'stopped' : 'ok'
      rows.push({ icon, state, label: part.label, ms: part.duration_ms,
        note: 'note' in part && typeof part.note === 'string' ? part.note : undefined,
        command: 'command' in part && typeof part.command === 'string' ? part.command : undefined,
        open: target ? () => openReader(target.type === 'page' ? 'wiki' : 'material', target.id) : undefined })
    } else if (part.type === 'permission' || part.type === 'web_search') {
      rows.push({ icon: part.type === 'web_search' ? 'globe' : 'file-pen', label: part.type === 'web_search' ? part.query : part.title,
        state: part.type === 'web_search' && part.execution === 'error' ? 'error' : 'ok',
        ms: part.type === 'web_search' ? part.duration_ms : null, tag: part.status })
    }
  }
  return rows
}

export function Trace({ started, live, stopped, steps, durationMs, children, waiting, agent, sending, answered, onStop }: {
  onStop?: () => void
  answered?: () => boolean
  started: number; live: boolean; stopped?: boolean; steps: Array<Step>; durationMs?: number | null; children?: ReactNode; waiting?: boolean; agent?: string; sending?: boolean
}) {
  const [open, setOpen] = useState(false)
  const running = steps.find(step => step.state === 'run') ?? steps.at(-1)
  const starting = live && !waiting && !running
  const status = useStartStatus(starting, started, answered)
  const failed = steps.filter(step => step.state === 'error').length
  if (!live && !stopped && !steps.length && (durationMs === null || durationMs === undefined) && !children) {return null}
  return <div className="th" data-open={open} data-state={live ? 'run' : 'done'}>
    <button type="button" className="th__sum w54" onClick={() => {if (steps.length) {setOpen(!open)}}} aria-expanded={steps.length ? open : undefined}>
      {live && waiting ? <>
        <WorkMark waiting /><span className="th__label">Waiting for your answer</span>
      </> : live ? <LiveLine started={started} step={running?.label} agent={agent} sending={sending} status={status} /> : <>
        <span className="th__mark"><Icon name={stopped ? 'square' : failed ? 'x' : 'check'} /></span>
        <span className="th__label">{typeof durationMs === 'number' ? (stopped ? 'Stopped after ' : 'Worked for ') + duration(durationMs) : stopped ? 'Stopped' : 'Work'}</span>
        {!!steps.length && <><span className="dot-sep">·</span><span className="th__time tnum">{steps.length} {steps.length === 1 ? 'step' : 'steps'}</span></>}
        {!!failed && <><span className="dot-sep">·</span><span className="th__err">{failed} failed</span></>}
      </>}
      {!!steps.length && <Icon name="chevron-down" className="chev" />}
    </button>
    {starting && status === 'slow' && onStop && <button type="button" className="btn ghost sm" onClick={onStop}>Stop</button>}
    {children}
    <div className="th__fold"><div>{open && <ol className="calls">{steps.map((step, index) => <Fragment key={index}>
      <li className="call" data-state={step.state}>
        <span className="call__ic"><Icon name={step.icon} /></span>
        <span className="call__lb">{step.open ? <button type="button" onClick={step.open}>{step.label}</button> : step.label}
          {(step.state === 'error' || step.tag) && <span className="call__tag" data-tone={step.state === 'error' || step.tag === 'Denied' ? 'danger' : 'ok'}>
            {step.state === 'error' ? 'Failed' : step.tag}
          </span>}
          {step.note && <span className="call__note">{step.note}</span>}
        </span>
        <span className="call__t">{typeof step.ms === 'number' && duration(step.ms)}</span>
      </li>
      {step.command && step.state !== 'run' && <li className="call-sub"><code>$ {step.command}</code></li>}
    </Fragment>)}</ol>}</div></div>
  </div>
}

function Question({ message, edit, branch }: { message: BbChatMessage; edit?: () => void; branch?: () => void }) {
  const text = textOf(message)
  const mentions = message.input?.mentions ?? []
  const content: Array<ReactNode> = []
  let offset = 0
  const chips: typeof mentions = []
  for (const ref of mentions) {
    const label = tokenLabel(ref.title, ref.type === 'chat' ? 26 : 28)
    const at = text.indexOf(label, offset)
    if (at < 0) { chips.push(ref); continue }
    content.push(text.slice(offset, at), <button type="button" key={at} className="m50-tok m50-tok--sent"
      data-type={ref.type === 'page' ? 'wiki' : ref.type} onClick={() => linkTo(ref)}>{label}</button>)
    offset = at + label.length
  }
  return <div className="msg msg--user" data-message-id={message.id}>
    <p className="q">{content}{text.slice(offset)}</p>
    {!!chips.length && <div className="cmp__mentions">
      {chips.map(ref => <button type="button" key={ref.type + ref.id} className="chip line" onClick={() => linkTo(ref)}>
        <Icon name={ref.type === 'chat' ? 'message-circle' : 'file-text'} />{ref.title}</button>)}
    </div>}
    {message.input?.quotes.map((q, i) => <button type="button" key={i} className="selchip" title={q.text} onClick={() => {
      if (q.source === 'chat') {window.dispatchEvent(new CustomEvent('paper:pin-show', { detail: { messageId: q.message_id } }))}
      else {openReader(q.source === 'page' ? 'wiki' : 'material', q.id, q.block_id ?? q.seg ?? undefined)}
    }}><Icon name="pin" /><span>«{q.text.slice(0, 56)}»</span></button>)}
    <div className="msg__acts">
      <button type="button" className="ib sm" data-tip="Copy" aria-label="Copy question" onClick={() => void copy(text).catch(report)}><Icon name="copy" /></button>
      {edit && <button type="button" className="ib sm" data-tip="Edit" aria-label="Edit question" onClick={edit}><Icon name="pencil" /></button>}
      {branch && <button type="button" className="ib sm" data-tip="Branch from here" aria-label="Branch from here" onClick={branch}><Icon name="git-branch" /></button>}
    </div>
  </div>
}

type TurnProps = {
  onStop?: () => void
  questions?: ReadonlyArray<PaperQuestion>; followUp?: FollowUp
  turn: Turn; index: number; last: boolean; chatId: string; engine: BbChatSnapshot['engine']; writable: boolean
  live?: LiveText; frozen?: boolean; waiting?: boolean; decisions?: Decisions; branch: (messageId: string) => void; edit?: () => void; retry?: () => void
}

export const TurnView = memo(function TurnView({ turn, index, last, chatId, engine, writable, live, frozen, waiting, decisions, branch, edit, retry, questions, followUp, onStop }: TurnProps) {
  const steps = stepsFor(turn.answers.flatMap(row => row.parts), !!live)
  const answer = turn.answers.at(-1)
  const question = turn.question
  const stopped = !!frozen || answer?.state === 'cancelled' || answer?.state === 'interrupted'
  const [mountedAt] = useState(Date.now)
  const started = Date.parse(question?.created_at ?? answer?.created_at ?? '') || mountedAt
  const pending = decisions && (!!decisions.native.length || decisions.product.some(p => p.status === 'pending'))
  if (decisions) {
    for (const { part, decision } of decisions.resolved) {
      if (part.messageId ? !turn.answers.some(a => a.id === part.messageId) : !last) {continue}
      steps.push({ icon: 'wrench', label: part.reason ?? part.subject, command: part.subject === 'command' ? part.detail ?? undefined : undefined,
        state: 'ok', tag: TAGS[decision === 'allow_once' ? 'once' : 'deny'][0] })
    }
    if (last) {for (const item of decisions.product) {
      if (item.status === 'pending') {continue}
      steps.push({ icon: item.kind === 'web_search' ? 'globe' : 'file-pen', label: item.title,
        state: item.effect === 'failed' ? 'error' : 'ok', tag: item.status })
    }}
  }
  return <article className={'turn' + (last ? ' is-last' : '') + (live ? ' is-live' : '')} data-i={index} id={'turn-' + index}
    style={last ? undefined : { contentVisibility: 'auto', containIntrinsicSize: 'auto 280px' }}>
    {question && <Question message={question} edit={edit} branch={!last && writable ? () => branch(question.id) : undefined} />}
    <div className="msg msg--asst" data-message-id={answer?.id}>
      <Trace started={started} agent={engineNames[engine]} live={!!live && !frozen} stopped={stopped} durationMs={answer?.work_duration_ms} steps={steps}
        waiting={last && !!live && !stopped && waiting} onStop={onStop}
        answered={() => !!live?.hasText(answer?.bbAssistant?.turnId) || !!answer?.parts.some(part => part.type === 'text' && !!part.text)}>
        {last && writable && pending && <Requests chatId={chatId} agent={engineNames[engine]} decisions={decisions} onDecision={() => live?.waitForResume(engine)} />}
      </Trace>
      {questions?.map(part => <ClosedQuestion key={part.id} part={part} who={engineNames[engine]} send={followUp} />)}
      <AnswerSources messages={turn.answers} chatId={writable ? chatId : undefined}>
        {turn.answers.map(message => message === answer && live && message.role === 'assistant'
          ? null : <Answer key={message.id} message={message} chatId={chatId} writable={writable} followUp={followUp} />)}
        {live && <StreamingText bus={live} answer={answer?.role === 'assistant' ? answer : undefined} stopped={!!frozen} />}
        {live && answer?.parts.some(part => part.type === 'answer_block') && <Answer
          message={{ ...answer, parts: answer.parts.filter(part => part.type === 'answer_block') }}
          chatId={chatId} writable={writable} />}
      </AnswerSources>
      {stopped && <div className="stopped"><Icon name="square" />Stopped — the answer above is partial.{retry && <button type="button" onClick={retry}>Retry</button>}</div>}
      {last && decisions?.product.map(item => item.status === 'allowed' && item.webSearch?.links?.length
        ? <WebLinks key={item.id} title={item.title} links={item.webSearch.links} /> : null)}
      {!live && answer && <AnswerActions i={index} retry={retry}
        copy={() => void copy(turn.answers.map(textOf).join('\n\n')).catch(report)}
        wiki={() => go('wiki', { p: answer.saved_page_id ?? undefined })} />}
    </div>
  </article>
})

export type Pending = { text: string; begin: number; started: number; shownMs?: number; previous?: string; agent?: string; sending?: boolean }

export function PendingTurn({ pending, frozen, onStop }: { pending: Pending; frozen?: boolean; onStop: () => void }) {
  useLayoutEffect(() => {
    const frame = requestAnimationFrame(() => {
      if (pending.shownMs !== undefined || isPageHidden()) {return}
      pending.shownMs = performance.now() - pending.begin
      mark('P08', pending.shownMs)
    })
    return () => cancelAnimationFrame(frame)
  }, [pending])
  return <article className="turn is-last is-live">
    <div className="msg msg--user"><p className="q">{pending.text}</p></div>
    <div className="msg msg--asst"><Trace started={pending.started} agent={pending.agent} sending={pending.sending} live={!frozen} stopped={frozen} steps={[]} onStop={onStop} /></div>
  </article>
}
