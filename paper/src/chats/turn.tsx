import { ChatPapers } from '../explore/ChatPapers'
import { isPageHidden } from '../shared/visibility';
import { clock, TAGS, WorkMark } from './reference'
import { AnswerFooter } from './SaveAnswer'
import { tokenLabel } from '../composer/references'
import { PlanHistory } from '../composer/Plan'
import { Fragment, memo, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Icon, mark, openReader, report } from '../core'
import { useClockTick, useStepLabel, useWorkStatus } from './activity'
import type { BbChatMessage, BbChatSnapshot, KbMessagePart } from '../types'
import { Answer, AnswerSources, WebLinks } from './answer'
import { Requests } from './decisions';
import { canUndo, changeLabel, UndoButton } from './undo'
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

// A send waits up to 20 s for the private agent service after an idle stop; say so when it is not ready.
const STARTING_CHECK_MS = 800

function LiveLine({ step, agent, sending, started, status }: {
  step?: string; agent?: string; sending?: boolean; started: number; status: ReturnType<typeof useWorkStatus>
}) {
  const label = useStepLabel(step)
  const [starting, setStarting] = useState(false)
  useEffect(() => {
    if (sending === undefined) {return}
    let live = true
    const check = () => { void Promise.resolve().then(() => window.skazPaper.bbPhase())
      .then(phase => { if (live) {setStarting(phase !== 'ready')} }, () => undefined) }
    const timer = setTimeout(check, STARTING_CHECK_MS)
    return () => { live = false; clearTimeout(timer) }
  }, [sending])
  const idle = sending === undefined && typeof status === 'number'
  const text = sending !== undefined ? starting ? 'Starting ' + (agent ?? 'the agent') : 'Waiting to send' : idle ? 'No news from ' + (agent ?? 'the agent') + ' for' : label ?? (status === 'writing' ? 'Working' : status === 'slow' && agent ? agent + ' hasn’t answered yet' :
    agent ? 'Starting ' + agent : 'Starting')
  return <>
    <WorkMark />
    <span className="th__label" title={text}>{text}</span>
    {idle ? <> <Clock key="idle" started={status} /></> :
      (!sending || status === 'slow') && <><span className="dot-sep">·</span><Clock started={started} /></>}
  </>
}

type Step = { icon: string; label: string; state: 'run' | 'ok' | 'error' | 'stopped'; tag?: string; note?: string; id?: string | null;
  ms?: number | null; command?: string; open?: () => void; search?: boolean; recordId?: string; action?: ReactNode; emptyReasoning?: boolean }

const TOOL_ICON: ReadonlyArray<[string, string]> = [
  ['skaz_wiki_index', 'book-open'],
  ['skaz_read_page', 'book-open'],
  ['skaz_wiki_create_page', 'file-pen'],
  ['skaz_wiki_edit_page', 'file-pen'],
  ['skaz_wiki_rename_page', 'file-pen'],
  ['skaz_wiki_delete_page', 'file-pen'],
  ['skaz_wiki_propose_fix', 'file-pen'],
  ['skaz_search', 'search'],
  ['skaz_grep', 'file-search'],
  ['skaz_neighbors', 'git-branch'],
  ['skaz_research_status', 'file-search'],
  ['skaz_science_search', 'search'],
  ['skaz_web_search', 'globe'],
  ['WebSearch', 'globe'],
  ['skaz_web_read', 'globe'],
  ['skaz_read_material', 'file-text'],
  ['skaz_list_materials', 'file-text'],
  ['skaz_list_folders', 'folder'],
  ['skaz_recent_speech', 'mic'],
  ['skaz_get_fragment', 'quote'],
  ['skaz_answer_blocks', 'layout-grid'],
  ['skaz_plan', 'list-checks'],
  ['skaz_study_make_deck', 'graduation-cap'],
  ['skaz_study_make_test', 'graduation-cap'],
  ['skaz_study_show', 'graduation-cap'],
  ['skaz_study_read', 'graduation-cap'],
  ['skaz_study_unclear', 'graduation-cap'],
  ['skaz_study_past_questions', 'graduation-cap'],
  ['skaz_study_mistakes', 'graduation-cap'],
  ['skaz_ask_user', 'message-circle'],
  ['skaz_me_edit', 'user-round'],
  ['reasoning', 'sparkles'],
  ['command', 'terminal'],
  ['plan-steps', 'list-checks'],
  ['plan-change', 'list-checks'],
  ['file-change', 'file-pen'],
  ['file-read', 'file-text'],
  ['tool-search', 'sparkles'],
  ['search', 'search'],
]

function toolIcon(name: string): string {
  return TOOL_ICON.find(([tool]) => name === tool || name.endsWith(tool))?.[1] ?? 'wrench'
}

function stepsFor(parts: Array<KbMessagePart>, live: boolean): Array<Step> {
  const rows: Array<Step> = []
  for (const part of parts) {
    if (part.type === 'tool') {
      const target = part.target
      const state = part.status === 'running' && live ? 'run' : part.status === 'error' ? 'error' : part.status === 'stopped' ? 'stopped' : 'ok'
      const note = 'note' in part && typeof part.note === 'string' ? part.note : undefined
      const command = 'command' in part && typeof part.command === 'string' ? part.command : undefined
      const emptyReasoning = part.name === 'reasoning' && !note && !command && state !== 'error'
      rows.push({ icon: toolIcon(part.name), state, label: part.label, ms: part.duration_ms, id: part.call_id,
        search: part.name.includes('search') || part.name === 'skaz_grep',
        note, command, emptyReasoning,
        open: target ? () => openReader(target.type === 'page' ? 'wiki' : 'material', target.id) : undefined })
    } else if (part.type === 'permission' || part.type === 'web_search') {
      rows.push({ icon: part.type === 'web_search' ? 'globe' : 'file-pen', label: part.type === 'web_search' ? part.query : part.title,
        state: part.type === 'web_search' && part.execution === 'error' ? 'error' : 'ok',
        ms: part.type === 'web_search' ? part.duration_ms : null, tag: part.status,
        recordId: part.id })
    }
  }
  const hasConcrete = rows.some(row => !row.emptyReasoning)
  if (hasConcrete) {return rows.filter(row => !row.emptyReasoning)}
  // Collapse consecutive bare reasoning markers into one calm step.
  return rows.filter((row, idx) => !row.emptyReasoning || idx === 0)
}

function planLabel(plan: BbChatSnapshot['plan']) {
  if (!plan || plan.ended) {return}
  const index = plan.steps.findIndex(step => step.status === 'in_progress')
  const step = plan.steps[index]
  if (step) {return 'Step ' + (index + 1) + ' of ' + plan.steps.length + ' · ' + step.text}
}

export function Trace({ started, live, stopped, steps, durationMs, children, waiting, agent, sending, plan, textAt, livePhase, textLength, onStop }: {
  onStop?: () => void
  plan?: BbChatSnapshot['plan']; textAt?: () => number; livePhase?: () => 'canvas' | 'writing' | undefined; textLength?: number
  started: number; live: boolean; stopped?: boolean; steps: Array<Step>; durationMs?: number | null; children?: ReactNode; waiting?: boolean; agent?: string; sending?: boolean
}) {
  const [userOpen, setUserOpen] = useState<boolean | undefined>(undefined)
  const [tickedPhase, setTickedPhase] = useState<'canvas' | 'writing' | undefined>()
  useClockTick(live, () => {
    const next = livePhase?.()
    if (next !== tickedPhase) {setTickedPhase(next)}
  })
  const phase = live ? (livePhase?.() ?? tickedPhase) : undefined
  const activeStep = steps.find(step => step.state === 'run')
  const running = activeStep ?? steps.at(-1)
  const query = running?.search ? running.note : undefined
  const tool = query ? running?.label + ' · ' + query : running?.label
  const planned = planLabel(plan)
  const phaseLabel = phase === 'canvas' ? 'Drawing visual canvas' : phase === 'writing' ? 'Writing answer' : undefined
  const label = planned
    ? (query ? planned + ' · ' + tool : planned)
    : activeStep
      ? tool
      : (phaseLabel ?? tool)
  const activity = waiting ? 'waiting' : live && (running || plan || textLength || phase)
    ? [steps.length, running?.id, running?.state, tool, plan?.sourceSeq, planned, phase, textLength].join('|') : ''
  const status = useWorkStatus(live, started, activity, textAt)
  const failed = steps.filter(step => step.state === 'error').length
  const hasDetails = !!steps.length || (!live && !!plan)
  const open = hasDetails && (userOpen ?? (live && steps.length > 0))
  if (!live && !stopped && !hasDetails && (durationMs === null || durationMs === undefined) && !children) {return null}
  return <div className="th" data-open={open} data-state={live ? 'run' : 'done'}>
    <button type="button" className="th__sum w54" onClick={() => {if (hasDetails) {setUserOpen(!open)}}} aria-expanded={hasDetails ? open : undefined}>
      {live && waiting ? <>
        <WorkMark waiting /><span className="th__label">Waiting for your answer</span>
      </> : live ? <LiveLine started={started} step={label} agent={agent} sending={sending} status={status} /> : <>
        {(stopped || !!failed) && <span className="th__mark"><Icon name={stopped ? 'square' : 'x'} /></span>}
        <span className="th__label">{typeof durationMs === 'number' ? (stopped ? 'Stopped after ' : 'Worked for ') + duration(durationMs) : stopped ? 'Stopped' : 'Work'}</span>
        {!!steps.length && <><span className="dot-sep">·</span><span className="th__time tnum">{steps.length} {steps.length === 1 ? 'step' : 'steps'}</span></>}
        {!!failed && <><span className="dot-sep">·</span><span className="th__err">{failed} failed</span></>}
      </>}
      {hasDetails && <Icon name="chevron-down" className="chev" />}
    </button>
    {live && !waiting && (status === 'slow' || typeof status === 'number') && onStop &&
      <button type="button" className="btn ghost sm" onClick={onStop}>Stop</button>}
    {children}
    <div className="th__fold"><div>
      {open && !live && plan && <PlanHistory plan={plan} />}
      {open && !!steps.length && <ol className="calls">{steps.map((step, index) => <Fragment key={step.recordId ?? index}>
      <li className="call" data-state={step.state}>
        <span className="call__ic"><Icon name={step.state === 'run' ? 'loader-circle' : step.icon} className={step.state === 'run' ? 'spin' : undefined} /></span>
        <span className="call__lb">{step.open ? <button type="button" onClick={step.open}>{step.label}</button> : step.label}
          {(step.state === 'error' || step.tag) && <span className="call__tag" data-tone={step.state === 'error' || step.tag === 'Denied' ? 'danger' : 'ok'}>
            {step.state === 'error' ? 'Failed' : step.tag}
          </span>}
          {step.note && <span className="call__note">{step.note}</span>}
        </span>
        <span className="call__t">{step.action ?? (typeof step.ms === 'number' && duration(step.ms))}</span>
      </li>
      {step.command && step.state !== 'run' && <li className="call-sub"><code>$ {step.command}</code></li>}
    </Fragment>)}</ol>}</div></div>
  </div>
}

function Question({ message, edit, first }: { message: BbChatMessage; edit?: () => void; first?: boolean }) {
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
  const long = !first || text.length <= 110 ? undefined : text.length > 260 ? 'xl' : 'long'
  return <div className="msg msg--user" data-message-id={message.id} data-first={first || undefined} data-long={long}>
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
    </div>
  </div>
}

type TurnProps = {
  papers?: Array<{id:string; found:number}>
  onStop?: () => void
  plan?: BbChatSnapshot['plan']; retryFailed?: boolean
  questions?: ReadonlyArray<PaperQuestion>; followUp?: FollowUp; sendMessage?: FollowUp
  turn: Turn; index: number; first?: boolean; last: boolean; chatId: string; engine: BbChatSnapshot['engine']; writable: boolean
  legacy?: boolean
  live?: LiveText; frozen?: boolean; waiting?: boolean; decisions?: Decisions; edit?: () => void; retry?: () => void
}

export const TurnView = memo(function TurnView({ papers, turn, index, first, last, chatId, engine, writable, legacy, live, frozen, waiting, decisions, edit, retry, retryFailed, questions, followUp, sendMessage, onStop, plan }: TurnProps) {
  const steps = stepsFor(turn.answers.flatMap(row => row.parts), !!live)
  const answer = turn.answers.at(-1)
  const question = turn.question
  const stopped = !!frozen || answer?.state === 'cancelled' || answer?.state === 'interrupted'
  const failed = !live && !stopped && (answer?.state === 'failed' || retryFailed)
  const failure = failed && [...turn.answers].reverse().find(row => row.failure?.message)?.failure
  const [mountedAt] = useState(Date.now)
  const started = Date.parse(question?.created_at ?? answer?.created_at ?? '') || mountedAt
  const pending = decisions && (!!decisions.native.length || decisions.product.some(p => p.status === 'pending'))
  if (decisions) {
    for (const { part, decision } of decisions.resolved) {
      if (part.messageId ? !turn.answers.some(a => a.id === part.messageId) : !last) {continue}
      steps.push({ icon: 'wrench', label: part.reason ?? part.subject, command: part.subject === 'command' ? part.detail ?? undefined : undefined,
        state: 'ok', tag: TAGS[decision === 'allow_once' ? 'once' : 'deny'][0] })
    }
    for (const item of decisions.product) {
      if (item.status === 'pending') {continue}
      const index = steps.findIndex(step => step.recordId === item.id)
      if (!last && index < 0) {continue}
      const change = canUndo(item) || item.status === 'undone'
      const row: Step = { recordId: item.id, icon: item.kind === 'web_search' ? 'globe' : item.kind === 'mcp_call' ? 'wrench' : 'file-pen',
        label: change ? changeLabel(item) + ' · ' + item.title : item.title,
        state: item.effect === 'failed' ? 'error' : 'ok', tag: item.status === 'undone' ? 'Undone' : item.status,
        note: item.kind === 'web_search' && item.effect === 'failed' ? item.detail ?? undefined : undefined,
        action: writable && canUndo(item) ? <UndoButton chatId={chatId} item={item} /> : undefined }
      if (index < 0) {steps.push(row)}
      else {steps[index] = row}
    }
  }
  // A later turn may have no plan or a different one. The answer owns its historical copy.
  const tracePlan = live ? plan : turn.answers.find(row => row.bbAssistant?.plan)?.bbAssistant?.plan
  const trace = <Trace started={started} agent={engineNames[engine]} live={!!live && !frozen} stopped={stopped}
    sending={live && !answer && !plan && !steps.length ? false : undefined}
    durationMs={answer?.work_duration_ms} steps={steps} plan={tracePlan}
    waiting={last && writable && !!live && !stopped && pending && waiting} onStop={onStop}
    textAt={() => live?.textAt(answer?.bbAssistant?.turnId) ?? 0}
    livePhase={() => live?.phase(answer?.bbAssistant?.turnId)}
    textLength={live && answer?.parts.reduce((length, part) => part.type === 'text' ? length + part.text.length : length, 0)}>
    {last && writable && pending && <Requests chatId={chatId} agent={engineNames[engine]} decisions={decisions}
      sendMessage={sendMessage} onDecision={() => live?.waitForResume(engine)} />}
  </Trace>
  return <article className={'turn' + (last ? ' is-last' : '') + (live ? ' is-live' : '')} data-i={index} id={'turn-' + index}
    style={last ? undefined : { contentVisibility: 'auto', containIntrinsicSize: 'auto 280px' }}>
    {question && <Question message={question} edit={edit} first={first} />}
    <div className="msg msg--asst" data-message-id={answer?.id}>
      {!live && trace}
      {questions?.map(part => <ClosedQuestion key={part.id} part={part} who={engineNames[engine]} send={followUp} />)}
      <AnswerSources messages={turn.answers} chatId={writable ? chatId : undefined}>
        {turn.answers.map(message => message === answer && live && message.role === 'assistant'
          ? null : <Answer key={message.id} message={message} chatId={chatId} writable={writable} followUp={followUp} />)}
        {live && <StreamingText bus={live} answer={answer?.role === 'assistant' ? answer : undefined} stopped={!!frozen} chatId={writable ? chatId : undefined} />}
        {live && answer?.parts.some(part => part.type === 'answer_block' && part.kind !== 'canvas') && <Answer
          message={{ ...answer, parts: answer.parts.filter(part => part.type === 'answer_block' && part.kind !== 'canvas') }}
          chatId={chatId} writable={writable} />}
      </AnswerSources>
      {papers && <ChatPapers papers={papers} />}
      {decisions?.product.map(item => item.status === 'allowed' && item.webSearch?.links?.length
        ? <WebLinks key={item.id} title={item.title} links={item.webSearch.links} /> : null)}
      {live && trace}
      {stopped && <div className="stopped"><Icon name="square" />Stopped — the answer above is partial.{retry && <button type="button" onClick={retry}>Retry</button>}</div>}
      {failed && <div className="stopped" role="alert"><Icon name="x" />
        {failure ? failure.message : engineNames[engine] + ' couldn’t finish the answer.'}
        {retry && <button type="button" onClick={retry}>Try again</button>}
      </div>}
      {!live && answer && <AnswerFooter key={answer.id} i={index} retry={failed ? undefined : retry} chatId={chatId} answer={answer}
        question={question} source={legacy ? 'legacy' : writable ? 'bb' : undefined}
        copy={() => void copy(turn.answers.map(textOf).join('\n\n')).catch(report)} />}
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
    <div className="msg msg--asst"><Trace started={pending.started} agent={pending.agent} sending={pending.sending ?? false} live={!frozen} stopped={frozen} steps={[]} onStop={onStop} /></div>
  </article>
}
