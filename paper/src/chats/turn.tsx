import { planQuestion } from '../../../frontend/src/api/bbPlan'
import { ChatPapers } from '../explore/ChatPapers'
import { isPageHidden } from '../shared/visibility';
import { TAGS, WorkMark } from './reference'
import { AnswerFooter } from './SaveAnswer'
import { sameChatData } from './snapshot'
import { shortMaterialLabel, tokenLabel } from '../composer/references'
import { PlanHistory } from '../composer/Plan'
import { Fragment, memo, useId, useMemo, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Icon, mark, openReader, report, useData } from '../core'
import { useBeside } from './beside'
import { lastWorkAt, useClockTick, useWorkStatus } from './activity'
import type { WorkTiming } from './activity'
import type { BbChatMessage, BbChatSnapshot, KbMessageInput, KbMessagePart, KbWebLink } from '../types'
import { Answer, AnswerSources, WebLinks } from './answer'
import { approvalLabel, readPermission, Requests } from './decisions';
import { canUndo, changeLabel, isSetup, openSetup, UndoButton } from './undo'
import { ClosedQuestion } from './question'
import type { FollowUp } from './question'
import type { PaperQuestion } from '../../../electron/paperContract'
import type { Decisions } from './decisions';
import { linkTo } from './dialogs'
import { copy, copyTextOfQuestion, engineNames, questionPresentation, quotesOf, textOf } from './model';
import type { Turn } from './model';
import { snapshotActivityPhase, StreamingText } from './stream';
import type { LiveText } from './stream';
import { ToolSetup } from '../composer/ToolSetup'
import { FileName } from '../composer/FileName'
import { FileChip } from '../composer/FileChip'
import { fileName, isChatFile } from '../composer/files'
import { McpFiles } from './McpFiles'
import { CanvasTurn } from './canvas/state'
import { canvasTurnId } from '../../../frontend/src/api/bbCanvas'
import { finalMessage } from '../../../frontend/src/api/bbPresentation'
import { countMaterials, countSources, ru, toolCaption, workTag } from './workLabels'
import { orderWebSteps } from './webOrder'
import './conversation.css'

export function duration(ms: number) {
  if (!Number.isFinite(ms) || ms < 0) {return ''}
  const sec = ru() ? ' с' : ' s'
  const min = ru() ? ' мин' : ' min'
  if (ms > 0 && ms < 1000) {return '<1' + sec}
  const seconds = Math.floor(ms / 1000)
  return seconds < 60 ? seconds + sec : Math.floor(seconds / 60) + min + ' ' + (seconds % 60) + sec
}

function Clock({ started }: { started: number }) {
  const time = useRef<HTMLSpanElement>(null)
  useClockTick(true, now => {
    const node = time.current
    if (node) {node.textContent = duration(Math.max(0, now-started))}
  })
  return <span ref={time} className="th__time tnum" />
}

function LiveLine({ step, agent, sending, status }: {
  step?: string; agent?: string; sending?: boolean; status: ReturnType<typeof useWorkStatus>
}) {
  const [service, setService] = useState<string>()
  useEffect(() => {
    if (sending !== true) {return}
    let active = true
    let timer = 0
    let checks = 0
    const check = async () => {
      try {
        const phase = await window.skazPaper?.bbPhase?.()
        if (!active) {return}
        setService(phase)
        if (phase && phase !== 'ready' && phase !== 'failed' && ++checks < 25) {
          timer = window.setTimeout(() => void check(), 800)
        }
      } catch {if (active) {setService('disconnected')}}
    }
    const release = window.skazPaper?.onSession?.(() => {window.clearTimeout(timer); void check()})
    timer = window.setTimeout(() => void check(),800)
    return () => {active = false; window.clearTimeout(timer); release?.()}
  },[sending])
  const [clock, setClock] = useState(Date.now)
  useClockTick(typeof status === 'number', setClock)
  const silent = typeof status === 'number' ? duration(clock-status) : ''
  const starting = service === 'waiting' || service === 'starting'
  const disconnected = service === 'failed' || service === 'disconnected'
  const who = agent ?? (ru() ? 'агента' : 'the agent')
  const text = sending === true && disconnected ? (ru() ? 'Связь с агентом прервана' : 'Connection to agent interrupted')
    : sending === true ? starting ? (ru() ? 'Запуск ' : 'Starting ') + who : (ru() ? 'Ожидание отправки' : 'Waiting to send')
    : sending === false && typeof status !== 'number' ? (ru() ? 'Ожидаю ответ ' : 'Waiting for ') + who
    : typeof status === 'number' ? (ru() ? 'Последнее обновление ' + silent + ' назад' : 'Last update ' + silent + ' ago')
    : step ?? (status === 'writing' ? (ru() ? 'Работаю' : 'Working') : status === 'slow' ?
      (ru() ? 'Ожидаю ответ ' + who : who + ' hasn’t answered yet') : (ru() ? 'Ожидаю ' : 'Waiting for ') + who)
  return <><WorkMark /><span className="th__label" title={text}>{text}</span></>
}

type Step = { name?: string; repeats?: Array<number | null | undefined>; icon: string; label: string; state: 'run' | 'ok' | 'error' | 'stopped' | 'unknown' | 'denied'; comment?: boolean; tag?: string; note?: string; id?: string | null;
  requestId?: string; originChatId?: string; startedAt?: number; completedAt?: number; messageId?: string; seq?: number; approved?: boolean
  ms?: number | null; command?: string; open?: () => void; search?: boolean; recordId?: string; action?: ReactNode; emptyReasoning?: boolean }

const TOOL_ICON: ReadonlyArray<[string, string]> = [
  ['skaz_wiki_index', 'book-open'],
  ['skaz_read_page', 'book-open'],
  ['skaz_wiki_create_page', 'file-pen'],
  ['skaz_wiki_edit_page', 'file-pen'],
  ['skaz_wiki_rename_page', 'file-pen'],
  ['skaz_wiki_delete_page', 'file-pen'],
  ['skaz_wiki_propose_fix', 'file-pen'],
  ['skaz_calculate', 'terminal'],
  ['skaz_search', 'search'],
  ['skaz_grep', 'file-search'],
  ['skaz_neighbors', 'git-branch'],
  ['skaz_research_status', 'file-search'],
  ['skaz_science_search', 'search'],
  ['skaz_web_search', 'globe'],
  ['WebSearch', 'globe'],
  ['skaz_web_read', 'globe'],
  ['skaz_read_material', 'file-text'],
  ['skaz_read_file', 'file-text'],
  ['skaz_chat_history', 'history'],
  ['skaz_topics', 'compass'],
  ['skaz_topic_paper', 'file-text'],
  ['skaz_topic_note', 'file-pen'],
  ['skaz_topic_action', 'list-checks'],
  ['skaz_ask_specialist', 'message-circle'],
  ['skaz_open_topic', 'arrow-right'],
  ['skaz_topic_search', 'search'],
  ['skaz_agent_chat', 'eye'],
  ['skaz_list_materials', 'file-text'],
  ['skaz_list_folders', 'folder'],
  ['skaz_recent_speech', 'mic'],
  ['skaz_get_fragment', 'quote'],
  ['skaz_answer_blocks', 'layout-grid'],
  ['skaz_plan', 'list-checks'],
  ['skaz_study_plan_test', 'graduation-cap'],
  ['skaz_study_make_deck', 'graduation-cap'],
  ['skaz_study_make_test', 'graduation-cap'],
  ['skaz_study_show', 'graduation-cap'],
  ['skaz_study_read', 'graduation-cap'],
  ['skaz_study_unclear', 'graduation-cap'],
  ['skaz_study_past_questions', 'graduation-cap'],
  ['skaz_study_mistakes', 'graduation-cap'],
  ['skaz_ask_user', 'message-circle'],
  ['skaz_skill_read','book-open'],
  ['skaz_skill_install','download'],
  ['skaz_mcp_list','plug'],
  ['skaz_mcp_propose','link'],
  ['skaz_mcp_call','plug'],
  ['skaz_me_search','brain'],
  ['skaz_list_folders','folder'],
  ['web-search','globe'],
  ['web-fetch','globe'],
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

function outcome(value: string) {
  const normalized = value.trim().toLowerCase().replaceAll('_',' ')
  if (normalized === 'denied' || normalized === 'deny' || normalized === 'rejected') {return 'Denied'}
  if (normalized === 'canceled') {return 'Cancelled'}
  return normalized.charAt(0).toUpperCase() + normalized.slice(1)
}

function initialSearch(message: BbChatMessage): Array<Step> {
  const first = message.bbAssistant?.bbLocalEvidence
  if (!first || message.bbInputUnavailable || message.bbAssistant?.withheld || (!message.parts.length &&
    (message.state === 'cancelled' || message.state === 'interrupted'))) {return []}
  const {matched, read, partial, failed, verified} = first
  const id = 'local-search-' + message.id
  const result = failed ? (ru() ? 'Поиск в библиотеке недоступен' : 'Library search unavailable')
    : partial ? (ru() ? 'Поиск завершён частично' : 'Incomplete search')
      : matched || read ? (ru() ? 'Поиск в библиотеке' : 'Searched the library')
        : (ru() ? 'Совпадений нет' : 'No matches')
  const rows: Array<Step> = [{id, icon:'search', state:failed ? 'error' : 'ok', messageId:message.id,
    label:result + (matched > 0 ? ' · ' + countSources(matched) : '')}]
  if (read > 0) {
    rows.push({id:id+'-read', icon:'book-open', state:'ok',
      label:(ru() ? 'Чтение · ' : 'Read ') + countSources(read)})
    if (verified) {rows.push({id:id+'-check', icon:'list-checks', state:'ok',
      label:ru() ? 'Расчёт проверен' : 'Calculation checked'})}
  }
  return rows
}

function stepsFor(message: BbChatMessage, live: boolean): Array<Step> {
  const parts = message.parts
  const fragments = new Map(message.bbAssistant?.fragments.map(f => [f.partStart,f]))
  const rows = initialSearch(message)
  for (const [index, part] of parts.entries()) {
    const fragment = fragments.get(index)
    if (fragment?.phase === 'commentary') {
      const label = textOf({...message, parts: parts.slice(index, fragment.partEnd), bbAssistant: undefined})
      if (label.trim()) {rows.push({icon:'message-circle',state:'ok',comment:true,id:fragment.id,label,
        messageId:message.id,seq:fragment.sourceSeqStart})}
    }
    if (part.type === 'tool') {
      const target = part.target
      const denied = 'denied' in part && part.denied === true
      const denial = 'deniedByUser' in part && part.deniedByUser === true ? 'Denied by you' : 'Denied'
      const state = denied ? 'denied' : part.status === 'running' && live ? 'run' : part.status === 'error' ? 'error' : part.status === 'stopped' ? 'stopped' : part.status === 'done' ? 'ok' : 'unknown'
      const note = 'note' in part && typeof part.note === 'string' ? part.note : undefined
      const command = 'command' in part && typeof part.command === 'string' ? part.command : undefined
      const emptyReasoning = part.name === 'reasoning' && !note && !command && state !== 'error'
      const found = part.found_materials ?? 0
      const read = part.read_materials ?? 0
      const countLabel = found > 0 && read > 0
        ? (ru() ? ' · Найдено ' : ' · Found ') + found + (ru() ? ' · Прочитано ' : ' · Read ') + read
        : found || read ? ' · ' + countMaterials(found || read) : ''
      const termination = 'termination' in part && typeof part.termination === 'string' ? outcome(part.termination) : 'Stopped'
      const label = part.name === 'tool' && /^[a-zA-Z0-9_.:-]+$/u.test(part.label) ? 'Tool · ' + part.label.replaceAll(/[_.:]+/gu,' ') : part.label
      rows.push({ name:part.name, icon: toolIcon(part.name), state, label: toolCaption(label) + countLabel,
        requestId:message.bbAssistant?.requestId,originChatId:message.bbOriginChatId,messageId:message.id,
        startedAt:fragment?.startedAt,completedAt:fragment?.completedAt,seq:fragment?.sourceSeqStart,
        tag: denied ? denial : state === 'stopped' ? termination : state === 'unknown' ? 'Result unknown' : undefined,
        ms: part.name === 'skaz_mcp_call' && state !== 'error' ? undefined : part.duration_ms, id: part.call_id,
        search: part.name.includes('search') || part.name === 'skaz_grep',
        note, command, emptyReasoning,
        open: target ? () => openReader(target.type === 'page' ? 'wiki' : 'material', target.id) : undefined })
    } else if (part.type === 'permission' || part.type === 'web_search') {
      const status = outcome(part.status)
      const execution = part.type === 'web_search' ? part.execution : null
      const state = status === 'Denied' ? 'denied' : ['Stopped','Interrupted','Cancelled'].includes(status) ? 'stopped'
        : execution === 'error' ? 'error' : execution === 'stopped' ? 'stopped'
          : execution === 'running' && live ? 'run' : execution === 'unknown' || execution === 'running' ? 'unknown' : 'ok'
      const tag = state === 'unknown' ? 'Result unknown' : state === 'run' ? undefined :
        execution === 'stopped' && state === 'stopped' ? 'Stopped' : status
      rows.push({icon:part.type === 'web_search' ? 'globe' : 'file-pen',
        label:part.type === 'web_search' ? part.query : part.title, state, tag,
        ms:part.type === 'web_search' ? part.duration_ms : null,
        recordId: part.id })
    }
  }
  const hasConcrete = rows.some(row => !row.emptyReasoning)
  if (hasConcrete) {return rows.filter(row => !row.emptyReasoning)}
  // Collapse consecutive bare reasoning markers into one calm step.
  return rows.filter((row, idx) => !row.emptyReasoning || idx === 0)
}

// Collapse only identical, consecutive, successful lookups. Keep each
// duration, and keep all decisions, edits, navigable targets and failures.
function repeatedLookups(steps: Array<Step>) {
  const result: Array<Step> = []
  for (const step of steps) {
    const prior = result.at(-1)
    if (step.name && (step.search || ['skaz_mcp_list','skaz_mcp_describe','tool-search','file-read'].includes(step.name)) &&
        prior?.name === step.name && prior.state === 'ok' && step.state === 'ok' &&
        !step.approved && !prior.approved && !step.open && !prior.open && !step.command && !prior.command &&
        step.label === prior.label && step.note === prior.note) {
      prior.repeats ??= [prior.ms]
      prior.repeats.push(step.ms)
    } else {result.push({...step})}
  }
  return result
}

function planLabel(plan: BbChatSnapshot['plan']) {
  if (!plan || plan.ended) {return}
  const index = plan.steps.findIndex(step => step.status === 'in_progress')
  const step = plan.steps[index]
  if (step) {return (ru()?'Шаг ':'Step ') + (index + 1) + (ru()?' из ':' of ') + plan.steps.length + ' · ' + step.text}
}

export function Trace({ started, live, stopped, steps, durationMs, children, waiting, agent, sending, plan, textAt, livePhase, snapshotPhase, textLength, onStop, timing }: {
  onStop?: () => void
  timing?: WorkTiming
  snapshotPhase?: 'canvas' | 'writing'
  plan?: BbChatSnapshot['plan']; textAt?: () => number; livePhase?: () => 'canvas' | 'writing' | undefined; textLength?: number
  started: number; live: boolean; stopped?: boolean; steps: Array<Step>; durationMs?: number | null; children?: ReactNode; waiting?: boolean; agent?: string; sending?: boolean
}) {
  const [userOpen, setUserOpen] = useState<boolean | undefined>(undefined)
  const [tickedPhase, setTickedPhase] = useState<'canvas' | 'writing' | undefined>()
  useClockTick(live, () => {
    const lastText = textAt?.()
    const next = !lastText || Date.now()-lastText < 3500 ? livePhase?.() : undefined
    if (next !== tickedPhase) {setTickedPhase(next)}
  })
  const disclosure = useId()
  const activeStep = [...steps].reverse().find(step => step.state === 'run')
  const phase = live ? (tickedPhase && livePhase?.()) ?? (activeStep ? undefined : snapshotPhase) : undefined
  const tool = activeStep?.search && activeStep.note ? activeStep.label + ' · ' + activeStep.note : activeStep?.label
  const planned = planLabel(plan)
  const phaseLabel = phase === 'canvas' ? (ru() ? 'Рисую визуализацию' : 'Drawing visual canvas') :
    phase === 'writing' ? (ru() ? 'Пишу ответ' : 'Writing answer') : undefined
  const label = phaseLabel ?? planned ?? tool
  const activity = waiting ? 'waiting' : live && (steps.length || plan || textLength)
    ? JSON.stringify([steps.map(s => [s.id, s.recordId, s.state, s.label, s.tag, s.note, s.command]), plan?.sourceSeq, planned, textLength]) : ''
  const status = useWorkStatus(live && !waiting, started, activity, textAt, timing)
  const failed = steps.filter(step => step.state === 'error').length
  const hasDetails = !!steps.length || (!live && !!plan)
  const open = hasDetails && (userOpen ?? false)
  const elapsed = typeof durationMs === 'number' ? duration(durationMs) : ''
  if (!live && !stopped && !hasDetails && !elapsed && !children) {return null}
  const heading = stopped ? (ru() ? 'Остановлено' : 'Stopped') :
    elapsed ? (ru() ? 'Время работы' : 'Worked for') : (ru() ? 'Ход работы' : 'Work')
  const kinds = [...new Set(steps.filter(step => !step.comment).map(step => step.icon))].slice(0, 3)
  const summary = <>
    {live ? <>
      {waiting ? <><WorkMark waiting /><span className="th__label">{ru() ? 'Ожидаю вашего решения' : 'Waiting for your answer'}</span></>
        : <LiveLine step={label} agent={agent} sending={sending} status={status}/>}
      <span className="dot-sep">·</span><Clock started={started} />
    </> : <>
      {kinds.map(icon => <Icon key={icon} name={icon} />)}
      <span className="th__label">{heading}{elapsed && ' ' + elapsed}</span>
      {!!failed && <span className="th__err">{failed} {ru() ? 'с ошибкой' : 'failed'}</span>}
    </>}
    {hasDetails && <Icon name="chevron-down" className="chev" />}
  </>
  const latest = live && !open && [...steps].reverse().find(step => step.comment)
  return <div className="th" data-open={open} data-state={live ? 'run' : 'done'}>
    {hasDetails ? <button type="button" className="th__sum w54" onClick={() => setUserOpen(!open)}
      aria-controls={disclosure} aria-expanded={open}>{summary}</button> :
      <div className="th__sum w54" role="status">{summary}</div>}
    {live && !waiting && onStop &&
      <button type="button" className="btn ghost sm work-stop" onClick={onStop}>Stop</button>}
    {latest && <p className="work-comment">{latest.label}</p>}
    <div className="th__fold" id={disclosure}><div>
      {open && !live && plan && <PlanHistory plan={plan} />}
      {open && !!steps.length && <ol className="calls">{repeatedLookups(steps).map((step, index) => <Fragment key={step.recordId ?? step.id ?? index}>
      {step.comment ? <li className="work-comment"><span>{step.label}</span>
        <button type="button" className="work-copy" aria-label={ru() ? 'Скопировать комментарий' : 'Copy update'}
          onClick={() => void copy(step.label).catch(report)}><Icon name="copy"/></button></li> : step.repeats ?
        <li className="call" data-state="ok"><span className="call__ic"><Icon name={step.icon}/></span>
          <details className="work-repeats"><summary className="chat-disclosure"><Icon name="chevron-right" size={14}/>
            <span>{step.label} ×{step.repeats.length}{step.note && ' · ' + step.note}</span></summary>
            <ol>{step.repeats.map((ms, i) => <li key={i}>{step.label}{typeof ms === 'number' && ' · ' + duration(ms)}</li>)}</ol>
          </details></li> : <li className="call" data-state={step.state}>
        <span className="call__ic"><Icon name={step.icon}/></span>
        <span className="call__lb">{step.open ? <button type="button" onClick={step.open}>{step.label}</button> : step.label}
          {(step.state === 'error' || step.tag) && <span className="call__tag" data-tone={step.state === 'error' || step.state === 'denied' ? 'danger' : step.state === 'ok' ? 'ok' : 'neutral'}>
            {workTag(step.state === 'error' ? 'Failed' : step.tag)}
          </span>}
          {step.note && <span className="call__note">{step.note}</span>}
        </span>
        <span className="call__t">{step.action ?? (typeof step.ms === 'number' && duration(step.ms))}</span>
      </li>}
      {step.command && step.state !== 'run' && <li className="call-sub"><code>$ {step.command}</code></li>}
    </Fragment>)}</ol>}</div></div>
    {children}
  </div>
}

function Question({message}: {message:BbChatMessage}) {
  const text = message.bbInputUnavailable ? '' : textOf(message)
  const materials = text.includes('@') && message.input?.mentions.filter(ref =>
    ref.type === 'material' && !text.includes(tokenLabel(ref.title)))
  return materials && materials.length ? <ShortQuestion message={message} materials={materials}/> : <QuestionBody message={message}/>
}

function ShortQuestion({message,materials}: {message:BbChatMessage; materials:KbMessageInput['mentions']}) {
  const {data} = useData('mentions:sent:' + JSON.stringify(materials.map(ref => ref.id)),async () =>
    new Map(await Promise.all(materials.map(async ref => [ref.id,await shortMaterialLabel(ref)] as const))))
  return <QuestionBody message={message} labels={data}/>
}

function QuestionBody({ message, labels }: { message: BbChatMessage; labels?:Map<string,string|undefined> }) {
  const noteOf = useBeside()?.note
  const unavailable = 'bbInputUnavailable' in message && message.bbInputUnavailable === true
  const question = questionPresentation(message)
  const text = unavailable ? '' : question.text
  const note = text ? noteOf?.(text) : undefined
  const copyValue = unavailable ? '' : copyTextOfQuestion(message)
  const mentions = message.input?.mentions ?? []
  const content: Array<ReactNode> = []
  let offset = 0
  const chips: typeof mentions = []
  for (const ref of mentions) {
    const label = labels?.get(ref.id) ?? tokenLabel(ref.title, ref.type === 'chat' ? 26 : 28)
    const at = text.indexOf(label, offset)
    if (at < 0) { chips.push(ref); continue }
    content.push(text.slice(offset, at), <button type="button" key={at} className="m50-tok m50-tok--sent"
      data-type={ref.type === 'page' ? 'wiki' : ref.type} onClick={() => linkTo(ref)}>{label}</button>)
    offset = at + label.length
  }
  if (note) {return <div data-message-id={message.id}>{note}</div>}
  return <div className="msg msg--user" data-message-id={message.id}>
    <div className="prompt-bubble">
    {unavailable && <div role="status">Message details are unavailable. Reload this chat to retry.</div>}
    {text && <p className="q">{content}{text.slice(offset)}</p>}
    <Attachments input={message.input} parts={message.parts} names={message.bbFiles}/>
    {!!chips.length && <div className="cmp__mentions">
      {chips.map(ref => <button type="button" key={ref.type + ref.id} className="chip line" onClick={() => linkTo(ref)}>
        <Icon name={ref.type === 'chat' ? 'message-circle' : 'file-text'} />{ref.title}</button>)}
    </div>}
    <Quotes input={message.input}/>
    {!unavailable && question.note && <div className="x-note">Plan changed: {question.note}</div>}
    </div>
    <div className="msg__acts">
      <button type="button" className="ib sm" data-tip="Copy" aria-label="Copy question" disabled={!copyValue.trim()} onClick={() => void copy(copyValue).catch(report)}><Icon name="copy" /></button>
    </div>
  </div>
}

function Quotes({ input }: { input?: KbMessageInput | null }) {
  const asked = input?.selection?.kind === 'study' ? input.selection.items[0]?.label : undefined
  if (asked && input) {return <>
    <span className="selchip" data-about=""><Icon name="list-checks" /><span>{asked}</span></span>
    <Quotes input={{ ...input, selection: undefined }}/>
  </>}
  return quotesOf(input).map((q, i) => <button type="button" key={i} className="selchip" title={q.text} onClick={() => {
    if (q.source === 'chat') {window.dispatchEvent(new CustomEvent('paper:pin-show', { detail: { messageId: q.message_id } }))}
    else {openReader(q.source === 'page' ? 'wiki' : 'material', q.id, q.block_id ?? q.seg ?? undefined)}
  }}><Icon name="pin" /><span>«{q.text.slice(0, 56)}»</span></button>)
}

function Attachments({input,parts,names}: {names?:BbChatMessage['bbFiles']; input?:KbMessageInput | null; parts?: ReadonlyArray<KbMessagePart>}) {
  if (!input?.attachments.length) {return null}
  const files = parts?.filter(part => part.type === 'file')
  const name = (id:string) => names?.find(f=>f.id === id)?.name ?? files?.find(f=>f.id === id)?.name ?? fileName(id)
  return <div className="work-files">{input.attachments.map((id,i) => isChatFile(id)
    ? <FileChip key={id+'-'+i} id={id} name={name(id) ?? 'File'} icon="file-text" picture/>
    : <span key={id+'-'+i}><Icon name="paperclip"/>{name(id) ?? <FileName id={id}/>}</span>)}</div>
}

type TurnProps = {
  pendingDecisions?: Decisions
  papers?: Array<{id:string; found:number}>
  /** What SKAZ did for this message. */
  steps?: ReactNode
  onStop?: () => void
  plan?: BbChatSnapshot['plan']; retryFailed?: boolean
  questions?: ReadonlyArray<PaperQuestion>; followUp?: FollowUp; sendMessage?: FollowUp
  turn: Turn; index: number; last: boolean; chatId: string; engine: BbChatSnapshot['engine']; writable: boolean
  legacy?: boolean
  live?: LiveText; frozen?: boolean; waiting?: boolean; decisions?: Decisions; retry?: () => void
}

function RepeatQuestion({input, send}: {input:string; send:FollowUp}) {
  const [busy,setBusy] = useState(false)
  async function repeat() {
    if (busy) {return}
    setBusy(true)
    try {await send(input)} catch (error) {report(error)} finally {setBusy(false)}
  }
  return <button type="button" className="btn ghost sm" disabled={busy} onClick={() => void repeat()}>
    {ru() ? 'Повторить вопрос' : 'Resend question'}
  </button>
}

export const TurnView = memo(function TurnView({ papers, steps: done, turn, index, last, chatId, engine, writable, legacy, live, frozen, waiting, decisions, pendingDecisions, retry, retryFailed, questions, followUp, sendMessage, onStop, plan }: TurnProps) {
  const steps = turn.answers.flatMap(row => stepsFor(row, !!live))
  const finals = useMemo(() => turn.answers.map(finalMessage),[turn.answers])
  const answer = finals.at(-1)
  const question = turn.question
  const hidden = turn.answers.some(row => row.bbAssistant?.withheldReason === 'sources')
  const stopped = !!frozen || answer?.state === 'cancelled' || answer?.state === 'interrupted'
  const partial = stopped && (live?.hasText(answer?.bbAssistant?.turnId) ||
    finals.some(row => row.parts.some(part => part.type === 'answer_block' || (part.type === 'text' && part.text.trim()))))
  const failed = !live && !stopped && (answer?.state === 'failed' || retryFailed)
  const failure = failed && [...turn.answers].reverse().find(row => row.failure?.message)?.failure
  const [mountedAt] = useState(Date.now)
  const started = Date.parse(question?.created_at ?? answer?.created_at ?? '') || mountedAt
  const requests = pendingDecisions ?? decisions
  const pending = requests && (!!requests.native.length || requests.product.some(p => p.status === 'pending'))
  // Retry only a complete plain question on the current writable turn. A new
  // text-only message would silently discard files, selections or permissions.
  const input = question?.input
  if (last && writable && !pending && !live && !stopped && !failed && sendMessage && answer &&
    !question?.bbInputUnavailable && !question?.bbFiles?.length && input?.text.trim() && !input.selection &&
    !input.mentions.length && !input.quotes.length && !input.attachments.length && !input.text_only) {
    const problem = steps.find(row => row.messageId === answer.id && row.state === 'error' &&
      (row.id === 'local-search-' + answer.id || ['skaz_search','skaz_grep'].includes(row.name ?? '')))
    if (problem) {problem.action = <RepeatQuestion input={input.text} send={sendMessage}/>}
  }
  if (decisions) {
    const history = [...decisions.resolved].sort((a,b) => (a.part.resolvedSeq ?? 0) - (b.part.resolvedSeq ?? 0))
    for (const { part, decision } of history) {
      if (!part.messageId || !turn.answers.some(a => a.id === part.messageId)) {continue}
      const read = readPermission(part)
      const recordId = JSON.stringify(['native',part.messageId,part.id])
      const matches = part.itemId ? steps.filter(step => step.messageId === part.messageId &&
        step.name && step.id === part.itemId) : []
      const match = matches.length === 1 ? matches[0] : undefined
      if (read && decision === 'deny' && match?.name === 'file-read' && match.state !== 'ok') {
        // OpenCode can report a denied read as a failed fileRead. Only the
        // exact call in this message is covered by the provider's decision.
        match.recordId = recordId
        match.label = read.label
        match.state = 'denied'
        match.tag = TAGS.deny[0]
        if (part.resolvedSeq !== undefined) {match.ms = undefined}
        continue
      }
      if (match && decision !== 'deny') {
        // A native tool may span a long permission dialog. Only show the
        // portion after approval, capped at the reported execution duration.
        const { resolvedAt } = part
        const { startedAt, completedAt } = match
        match.approved = true
        match.ms = resolvedAt !== undefined && completedAt !== undefined && completedAt >= resolvedAt
          ? Math.min(match.ms ?? Infinity, completedAt - Math.max(startedAt ?? resolvedAt,resolvedAt)) : undefined
      }
      const row: Step = { recordId, messageId:part.messageId, seq:part.resolvedSeq,
        icon: read ? 'file-text' : 'wrench', label: read?.label ?? approvalLabel(part),
        command: part.subject === 'command' && !match?.command ? part.detail ?? undefined : undefined,
        state: decision === 'deny' ? 'denied' : 'ok', tag: TAGS[decision === 'allow_once' ? 'once' : decision === 'allow_chat' ? 'chat' : 'deny'][0] }
      // Sequence orders unattached history within its answer. It never grants
      // authority to alter a neighbouring tool's status or duration.
      const {resolvedSeq} = part
      const at = match ? steps.indexOf(match) : resolvedSeq === undefined ? -1 :
        steps.findIndex(step => step.messageId === part.messageId && step.seq !== undefined && step.seq > resolvedSeq)
      if (at >= 0) {steps.splice(at,0,row)}
      else {
        let end = steps.length
        while (end > 0 && steps[end-1]?.messageId !== part.messageId) {--end}
        steps.splice(end || steps.length,0,row)
      }
    }
    for (const item of decisions.product) {
      if (item.status === 'pending') {continue}
      const index = steps.findIndex(step => step.recordId === item.id)
      const change = canUndo(item) || item.status === 'undone'
      const row: Step = { recordId: item.id, icon: item.kind === 'web_search' ? 'globe' : item.kind === 'mcp_call' || item.kind === 'mcp_connect' ? 'plug' : item.kind === 'skill_install' ? 'download' : 'file-pen',
        label: 'purpose' in item && item.purpose === 'study_consent' ? 'Тест по общим знаниям' : item.mcp ? item.mcp.name + ' · ' + item.mcp.operation : change ? changeLabel(item) + ' · ' + item.title : isSetup(item) && item.detail ? item.title + ' · ' + item.detail : item.title,
        state: item.effect === 'failed' ? 'error' : (item.kind === 'question' && item.answer === 'Отмена') || outcome(item.status) === 'Denied' ? 'denied' : item.status === 'cancelled' ? 'stopped' : 'ok',
        tag: item.kind === 'question' && 'purpose' in item && item.purpose === 'study_consent' ? item.answer ?? 'Отменено' : item.status === 'allowed' && item.mcp ? ({chat:'Allowed in this chat',once:'Allowed once',auto:'Automatic',pending:'Pending',denied:'Denied'})[item.mcp.scope] : outcome(item.status),
        note: item.mcp?.failure ?? item.setup?.failure ?? (item.kind === 'web_search' && item.effect === 'failed' ? item.detail ?? undefined : undefined),
        action: writable && canUndo(item) ? <UndoButton chatId={chatId} item={item} />
          : isSetup(item) && item.effect === 'applied' ? <button type="button" className="btn sm ghost" onClick={() => openSetup(item)}>Settings</button>
          : undefined }
      if (item.kind === 'question' && item.plan) {
        const step = steps.find(entry => entry.name === 'skaz_study_plan_test' && !entry.tag)
        const shown = step ?? row
        shown.icon = 'graduation-cap'
        shown.recordId = item.id
        shown.label = 'Test plan · ' + item.plan.count + (item.plan.count === 1 ? ' question' : ' questions')
        shown.tag = item.answer === null ? 'Cancelled' : item.answer === item.questions[0]?.options[0]?.label ? 'Approved'
          : item.answer === item.questions[0]?.options[1]?.label ? 'Cancelled' : 'Changed by you'
        shown.state = shown.tag === 'Cancelled' ? 'denied' : 'ok'
        if (step) {continue}
      }
      const study = item.kind === 'question' && item.purpose === 'study_consent'
      if (study) {
        row.icon = 'graduation-cap'
        const at = steps.findIndex(step => step.name === 'skaz_study_make_test')
        if (at >= 0) {
          // A declined request is not a failed creation. A second, distinct
          // call still owns its own result and must not be hidden here.
          steps.splice(at, row.state === 'denied' ? 1 : 0, row)
          continue
        }
      }
      // Authorization alone does not establish that a web request succeeded.
      const observed = steps[index]
      if (item.kind === 'web_search' && observed) {
        row.ms = observed.ms
        if (observed.state !== 'ok' && row.state === 'ok') {
          row.state = observed.state
          row.tag = observed.tag
        }
      }
      if (index < 0) {steps.push(row)}
      else {steps[index] = row}
    }
  }
  // A later turn may have no plan or a different one. The answer owns its historical copy.
  const tracePlan = live ? plan : turn.answers.find(row => row.bbAssistant?.plan)?.bbAssistant?.plan
  const snapshotSeq = answer?.bbAssistant?.fragments.reduce((seq,fragment) =>
    Math.max(seq,fragment.sourceSeqEnd), answer.bbAssistant.inputSeq ?? 0)
  const trace = <Trace started={started} agent={engineNames[engine]} live={!!live && !frozen} stopped={stopped}
    sending={live && !answer && !plan && !steps.length ? false : undefined}
    durationMs={answer?.work_duration_ms} steps={decisions ? orderWebSteps(steps, decisions.product) : steps} plan={tracePlan}
    waiting={last && writable && !!live && !stopped && pending && waiting} onStop={onStop}
    textAt={() => live?.textAt(answer?.bbAssistant?.turnId) ?? 0}
    timing={live && {recordedAt:Math.max(lastWorkAt(turn.answers),tracePlan?.updated_at ?? 0),
      turnId:answer?.bbAssistant?.turnId, onText:live.onText}}
    livePhase={() => live?.phase(answer?.bbAssistant?.turnId,snapshotSeq)}
    snapshotPhase={live && snapshotActivityPhase(answer)}
    textLength={live && answer?.parts.reduce((length, part) => part.type === 'text' ? length + part.text.length : length, 0)}>
    {last && writable && pending && <Requests chatId={chatId} agent={engineNames[engine]} decisions={requests}
      sendMessage={sendMessage} onDecision={() => live?.waitForResume(engine)} />}
  </Trace>
  const links = new Map<string,KbWebLink>()
  let inlineSearches = 0
  const include = (link: KbWebLink) => {
    if (!URL.canParse(link.url)) {return}
    const url = new URL(link.url)
    if (!['http:','https:'].includes(url.protocol) || url.username || url.password) {return}
    if (!links.has(url.href)) {links.set(url.href,link)}
  }
  for (const message of finals) {
    for (const part of message.parts) {
      if (part.type === 'web_search' && part.status === 'allowed' && part.links.length) {inlineSearches++;part.links.forEach(include)}
    }
  }
  const searches = decisions?.product.filter(item => item.webSearch && (item.status === 'allowed' ||
    (item.status === 'denied' && item.auto && item.webSearch.rules))) ?? []
  for (const item of searches) {if (item.status === 'allowed') {item.webSearch?.links?.forEach(include)}}
  const showWeb = links.size > 0 || searches.some(item => item.webSearch?.hidden?.length ||
    (item.webSearch?.rules && (item.effect === 'applied' || item.status === 'denied')))
  const owner = answer?.bbOriginChatId ?? chatId
  return <CanvasTurn chatId={owner} turnId={answer ? canvasTurnId(answer) : turn.id} language={ru() ? 'ru' : 'en'}>
  <article className={'turn' + (last ? ' is-last' : '') + (live ? ' is-live' : '')} data-i={index} id={'turn-' + index}
    style={last ? undefined : { contentVisibility: 'auto', containIntrinsicSize: 'auto 280px' }}>
    {question && <Question message={question} />}
    {writable && question && <ToolSetup text={textOf(question)} sent/>}
    {done}
    <div className="msg msg--asst" data-message-id={answer?.id}>
      {hidden ? <div className="stopped" role="status">{ru()
        ? 'Ответ скрыт. Изменился доступ или недоступны исходные данные.'
        : 'Answer hidden. Access changed or the source data is unavailable.'}</div> : <>
      {trace}
      {questions?.map(part => <ClosedQuestion key={part.id} part={part} who={engineNames[engine]} send={followUp} />)}
      <AnswerSources messages={finals} chatId={writable ? chatId : undefined}
        actions={!live && answer && (!stopped || partial) && <AnswerFooter key={answer.id} i={index} chatId={chatId} answer={answer}
          question={question} source={legacy ? 'legacy' : writable ? 'bb' : undefined}
          messages={finals} />}>
        {finals.map(message => message === answer && live && message.role === 'assistant'
          ? null : <Answer key={message.id} message={message} chatId={owner} writable={writable && owner === chatId} followUp={followUp} />)}
        {live && <StreamingText bus={live} answer={answer?.role === 'assistant' ? turn.answers.at(-1) : undefined}
          questionSeq={question?.seq} inputSeq={question?.bbInputSeq} stopped={!!frozen} chatId={writable ? chatId : undefined} />}
        {papers && <ChatPapers papers={papers} />}
        {decisions && writable && <McpFiles chatId={owner} items={decisions.product}/>}
        {showWeb && <WebLinks title={inlineSearches + searches.length > 1 ? 'Search results' : searches[0]?.title ?? 'Sources'}
          links={[...links.values()]} searches={searches} chatId={last && writable && owner === chatId ? chatId : undefined}/>}
        {stopped && (partial || retry) && <div className="stopped">
          {partial && (ru() ? 'Ответ не завершён.' : 'This answer is incomplete.')}
          {retry && <button type="button" onClick={retry}>Retry delivery</button>}
        </div>}
        {failed && <div className="stopped" role="alert"><Icon name="x" />
          {failure ? failure.message : engineNames[engine] + ' couldn’t finish the answer.'}
          {retry && <button type="button" onClick={retry}>Retry delivery</button>}
        </div>}
      </AnswerSources>
      </>}
    </div>
  </article></CanvasTurn>
}, (before, after) => sameChatData(before, after))

export type Pending = { input?: KbMessageInput; text: string; begin: number; started: number; shownMs?: number; previous?: string; agent?: string; sending?: boolean }

export function PendingTurn({ pending, frozen, onStop }: { pending: Pending; frozen?: boolean; onStop?: () => void }) {
  const question = planQuestion(pending.text)
  const note = useBeside()?.note?.(question.text)
  useLayoutEffect(() => {
    const frame = requestAnimationFrame(() => {
      if (pending.shownMs !== undefined || isPageHidden()) {return}
      pending.shownMs = performance.now() - pending.begin
      mark('P08', pending.shownMs)
    })
    return () => cancelAnimationFrame(frame)
  }, [pending])
  return <article className="turn is-last is-live">
    {note ?? <div className="msg msg--user"><div className="prompt-bubble"><p className="q">{question.text}</p>
      <Attachments input={pending.input}/><Quotes input={pending.input}/>
      {question.note && <div className="x-note">Plan changed: {question.note}</div>}</div></div>}
    <div className="msg msg--asst">{frozen
      ? <span className="th__label" role="status"><WorkMark/> {ru() ? 'Останавливаю…' : 'Stopping…'}</span>
      : <Trace started={pending.started} agent={pending.agent} sending={pending.sending ?? false} live steps={[]} onStop={onStop} />}</div>
  </article>
}
