import { KIND } from './reference'
import { useCallback, useMemo, useRef, useState } from 'react'
import type { PaperQuestion } from '../../../electron/paperContract'
import { BB_HISTORY_RANGE } from '../../../frontend/src/api/bbChat'
import { bbAssistantMessageId } from '../../../frontend/src/api/bbCanvas'
import { Icon, invalidate, mark, report, toast, useData, useIncrementalData } from '../core'
import type {
  BbCapabilityRequest, BbCapabilityResponse, BbChatMessage, BbNativeAnswer, BbNativeInteraction, BbProductInteraction, BbResolvedApproval,
  BbSetupCard, BbTestPlan, KbTestPlan, BbProductPage,
} from '../types'
import { capability } from './model'
import { useChangeNotice } from './undo'
import { WikiChange, wikiTitle, wikiVerb } from './WikiChange'
import { WebRules } from './WebRules'
import { ru } from './workLabels'
import type { FollowUp } from './question'
import { TestPlan, planWords, readyPlan } from '../study/TestPlan'
import { openLibrary } from '../shared/library'

export type Decisions = {
  native: ReadonlyArray<BbNativeInteraction>
  resolved: ReadonlyArray<BbResolvedApproval>
  product: ReadonlyArray<BbProductInteraction>
}

/** Free text is an answer only when there is exactly one unambiguous recipient. */
function textQuestion(decisions: Decisions) {
  if (decisions.native.length) {return}
  const pending = decisions.product.filter(item => item.status === 'pending')
  const item = pending[0]
  if (pending.length !== 1 || item?.kind !== 'question' || item.originChatId || item.late !== false ||
    item.purpose === 'study_consent' || item.id.startsWith('q-study-') || item.questions.length !== 1 ||
    !item.questions[0]?.allowFreeText || item.questions[0].multiSelect) {return}
  return item.id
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

// One native turn may contain several answers after Send now. An approval
// identifies a provider turn, and only sometimes a particular tool call.
export function approvalAnchors(messages: ReadonlyArray<BbChatMessage>) {
  const index = new Map<string,Array<BbChatMessage>>()
  for (const message of messages) {
    if (message.role !== 'assistant') {continue}
    const id = message.bbAssistant ? bbAssistantMessageId(message.bbAssistant.turnId) : message.bbNativeId ?? message.id
    const key = JSON.stringify([message.bbOriginChatId,id])
    const entries = index.get(key)
    if (entries) {entries.push(message)}
    else {index.set(key,[message])}
  }
  return (part:BbResolvedApproval['part'], origin?:string):BbResolvedApproval['part'] => {
    const group = index.get(JSON.stringify([origin,part.messageId]))
    const first = group?.[0]
    if (!group || !first) {return {...part,messageId:null}}
    // Historical fragment sequences are shifted with their owning message.
    const offset = origin ? Math.floor(first.seq / BB_HISTORY_RANGE) * BB_HISTORY_RANGE : 0
    const seq = part.resolvedSeq === undefined ? undefined : part.resolvedSeq + offset
    if (group.length === 1 && first.bbAssistant?.inputSeq === undefined) {
      return {...part,messageId:first.id,resolvedSeq:seq}
    }
    if (!part.itemId) {return {...part,messageId:null}}
    const matches = group.flatMap(message => (message.bbAssistant?.fragments ?? []).flatMap(fragment =>
      fragment.callId === part.itemId ? [{message,fragment}] : []))
    const exact = matches.length < 2 ? matches : matches.filter(({fragment}) =>
      seq !== undefined && fragment.sourceSeqStart <= seq && seq <= fragment.sourceSeqEnd)
    const owner = exact.length === 1 ? exact[0]?.message : undefined
    const boundary = owner?.bbAssistant?.inputSeq
    if (!owner || (boundary !== undefined && part.resolvedSeq !== undefined && part.resolvedSeq < boundary)) {
      return {...part,messageId:null}
    }
    return {...part,messageId:owner.id,resolvedSeq:seq}
  }
}

type ProductHistory = BbProductPage & {library: string | null; chatId: string}

async function readProduct(chatId: string, previous?: ProductHistory): Promise<ProductHistory> {
  const library = openLibrary()
  const since = previous?.chatId === chatId && previous.library === library ? previous.cursor : undefined
  const reply = await capability({op:'product.list', chatId, ...(since !== undefined && {since})})
  if (reply.kind !== 'product' || !Array.isArray(reply.interactions) || library !== openLibrary()) {
    throw new Error('Can’t read chat permissions.')
  }
  const rows: ReadonlyArray<BbProductInteraction> = reply.interactions
  const changes = new Map(rows.map(item => [item.id, item]))
  const cursor = Number.isSafeInteger(reply.cursor) && (reply.cursor ?? -1) >= 0 ? reply.cursor : undefined
  if (reply.partial !== true) {return {library, chatId, cursor, interactions:[...changes.values()]}}
  if (since === undefined || !previous) {throw new Error('Can’t read chat permissions.')}
  const retained = previous.interactions.map(item => {
    const updated = changes.get(item.id)
    changes.delete(item.id)
    return updated ?? item
  })
  return {library, chatId, cursor, interactions:[...changes.values(), ...retained]}
}

export function useDecisions(chatId: string | undefined, chainIds?: ReadonlyArray<string>, messages?: ReadonlyArray<BbChatMessage>) {
  const [answered, setAnswered] = useState<{id:string; chatId?:string; library:string|null}>()
  const library = openLibrary()
  const dismiss = useCallback((id:string) => setAnswered({id, chatId, library}), [chatId, library])
  const parents = chainIds?.filter(id => id !== chatId) ?? []
  // A decision invalidates the active chat. Its predecessors are read-only.
  const history = useData(chatId && parents.length ? 'earlier-decisions:' + JSON.stringify([library, parents]) : null, async () => {
    const product: Array<BbProductInteraction> = []
    const records: Array<{id:string; resolved:ReadonlyArray<BbResolvedApproval>; questions:ReadonlyArray<PaperQuestion>}> = []
    for (const id of parents) {
      const [bb, skaz] = await Promise.all([readInteractions(id), capability({op:'product.list',chatId:id})])
      if (skaz.kind !== 'product') {throw new Error('Earlier decisions could not be loaded.')}
      records.push({id, resolved:bb.resolved ?? [],questions:bb.questions ?? []})
      for (const item of skaz.interactions) {
        if (item.status !== 'pending') {product.push({...item, originChatId:id, undoable:false})}
      }
    }
    return {records,product}
  })
  // An inherited provider may reuse a native ID already in use in the active chat.
  // Resolve cached decisions against the visible page again as older pages arrive.
  const anchorApproval = useMemo(() => approvalAnchors(messages ?? []),[messages])
  const earlier = useMemo(() => {
    const resolved: Array<BbResolvedApproval> = []
    const questions: Array<PaperQuestion> = []
    if (parents.length && history.data) {
      const ids = new Map<string,string>()
      for (const message of messages ?? []) {
        if (message.bbOriginChatId && message.bbNativeId) {
          ids.set(JSON.stringify([message.bbOriginChatId,message.bbNativeId]),message.id)
        }
      }
      for (const row of history.data.records) {
        const anchor = (id:string | null) => id && ids.get(JSON.stringify([row.id,id]))
        for (const {part,decision} of row.resolved) {
          resolved.push({decision,part:anchorApproval(part,row.id)})
        }
        for (const item of row.questions) {
          const messageId=anchor(item.messageId)
          if (messageId) {questions.push({...item,messageId})}
        }
      }
    }
    return {resolved,questions}
  },[history.data,messages,parents.length,anchorApproval])
  const native = useIncrementalData<InteractionHistory>(chatId ? 'chats:interactions:' + chatId : null, async previous => {
    if (!chatId) { throw new Error('Missing chat.') }
    return readInteractions(chatId, previous)
  })
  const product = useData<ProductHistory>(chatId ? 'chats:product:' + chatId : null, {async update(previous) {
    if (!chatId) { throw new Error('Missing chat.') }
    return readProduct(chatId, previous)
  }})
  useChangeNotice(chatId, product.data?.interactions)
  const questions = useMemo(() => {
    const byMessage = new Map<string, Array<PaperQuestion>>()
    for (const q of [...earlier.questions, ...native.data?.questions ?? []]) {
      const current = byMessage.get(q.messageId)
      if (current) {current.push(q)}
      else {byMessage.set(q.messageId, [q])}
    }
    return byMessage
  }, [native.data,earlier])
  const all = useMemo(() => {
    const current = (native.data?.resolved ?? []).map(({part,decision}) => ({decision,part:anchorApproval(part)}))
    const hidden = answered && answered.chatId === chatId && answered.library === library ? answered.id : undefined
    const visible = product.data?.interactions.filter(item => item.id !== hidden || item.status !== 'pending') ?? []
    return parents.length && history.data ? {
      resolved: [...earlier.resolved,...current],
      product: [...history.data.product, ...visible],
    } : {resolved: current,product: visible}
  }, [native.data,product.data,history.data,parents.length,earlier,anchorApproval,answered,chatId,library])
  const decisions = { native: native.data?.interactions ?? [], ...all }
  return {
    questions, dismiss, decisions,
    questionId: native.data && product.data ? textQuestion(decisions) : undefined,
    error: native.error ?? product.error ?? history.error,
  }
}

const titles = {
  command: 'Run a command?', file_change: 'Change a file?', tool_use: 'Use a tool?',
  plan: 'Approve the plan?', permission_grant: 'Give access?',
}
type Approval = Extract<BbNativeInteraction, { kind: 'approval' }>
type Question = Extract<BbNativeInteraction | BbProductInteraction, { kind: 'question' }>
type Commit = (request: BbCapabilityRequest) => void

export function readPermission(part: Approval) {
  if (part.subject !== 'tool_use' || part.detail !== 'read') {return}
  const skill = part.note === 'SKILL.md'
  if (ru()) {
    return skill ? {
      title:'Прочитать SKILL.md?', label:'Чтение инструкций навыка · SKILL.md',
      explanation:'Агент просит один раз прочитать инструкции навыка. Это разрешение не меняет настройки.',
    } : {
      title:'Прочитать файл?', label:'Чтение файла',
      explanation:'Агент просит один раз прочитать файл. Имя файла скрыто.',
    }
  }
  return skill ? {
    title:'Read SKILL.md?', label:'Read skill instructions · SKILL.md',
    explanation:'The agent wants to read the skill instructions once. This permission does not change your settings.',
  } : {
    title:'Read a file?', label:'File read',
    explanation:'The agent wants to read a file once. The file name is hidden.',
  }
}

/** Adding a skill or a connection. It changes every chat, so the card says what happens after Allow. */
function setupCard(kind: 'mcp_connect' | 'skill_install', from?: BbSetupCard) {
  const publisher = from?.package ? (ru() ? 'SKAZ скачает эту программу и запустит её на этом компьютере. Издателя SKAZ не проверял. '
    : 'SKAZ will download this program and run it on this computer. SKAZ has not verified the publisher. ')
    : from?.local ? (ru() ? 'Сервер работает на этом компьютере. ' : 'The server runs on this computer. ')
    : from?.verified ? '' : (ru() ? 'SKAZ не проверял издателя. ' : 'SKAZ has not verified the publisher. ')
  if (kind === 'skill_install') {return ru() ? {
    title:'Установить навык?', action:'Установить',
    note:'Навык появится у всех агентов. Издателя SKAZ не проверял. Вложенные скрипты не запускаются.',
  } : {
    title:'Install this skill?', action:'Install',
    note:'The skill is added for all agents. SKAZ has not verified the publisher. Bundled scripts never run.',
  }}
  if (ru()) {return {title:'Подключить приложение?', action:'Подключить',
    note:publisher + (from?.package ? '' : 'SKAZ обратится по этому адресу. ') +
      'Подключение сохранится для всех чатов. Передача данных требует отдельного разрешения.'}}
  return {title:'Connect this app?', action:'Connect',
    note:publisher + (from?.package ? '' : 'SKAZ will contact this address. ') +
      'The connection is saved for all chats. Sharing data needs separate permission.'}
}

/** What exactly is added: the skill in its own words, or everything the server is started with. */
function SetupDetails({setup}: {setup: BbSetupCard}) {
  const russian = ru()
  const {files = 0, leftOut = 0} = setup
  // A setting that is nothing but the key itself is already named by its field below.
  const settings = setup.settings?.filter(row => row.value !== '{' + row.name + '}')
  const parts = [
    files ? (russian ? 'Файлов кроме SKILL.md: ' : 'Files besides SKILL.md: ') + files : '',
    leftOut ? (russian ? 'Не добавятся (не текст или слишком большие): ' : 'Not added (not text or too large): ') + leftOut : '',
  ].filter(Boolean)
  return <>
    {setup.name && <p className="perm__why"><b>{setup.name}</b>{setup.description && ' · ' + setup.description}</p>}
    {!!parts.length && <small className="perm__note">{parts.join(' · ')}</small>}
    {setup.warning && <p className="setup-warning" role="alert"><Icon name="triangle-alert" size={14}/><span>{setup.warning}</span></p>}
    {!!settings?.length && <dl className="setup-settings">{settings.map(row =>
      <div key={row.name}><dt>{row.name}</dt><dd>{row.value}</dd></div>)}</dl>}
  </>
}

/** Keys only the user knows. They live in these inputs until the decision takes them. */
function SetupKeys({fields, disabled, onReady, submit}: {
  fields: ReadonlyArray<string>; disabled: boolean; onReady: (ready: boolean) => void; submit: () => void
}) {
  const russian = ru()
  return <fieldset className="setup-keys" disabled={disabled} onInput={event =>
    onReady([...event.currentTarget.querySelectorAll('input')].every(input => input.value.trim()))}>
    <legend>{russian ? 'Ключи введите здесь, не в чате. Агент их не увидит, они уйдут только этому подключению.'
      : 'Type the keys here, not in the chat. The agent never sees them. They go only to this connection.'}</legend>
    {fields.map(name => <label key={name}><span>{name}</span>
      <input type="password" name={name} autoComplete="off" spellCheck={false} maxLength={4000}
        onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing && !event.repeat) {event.preventDefault(); submit()} }}/>
    </label>)}
  </fieldset>
}

export function approvalLabel(part: Approval) {
  if (part.subject === 'tool_use') {return ru() ? 'Разрешение на вызов инструмента' : 'Tool permission'}
  return part.reason || ({
    command: ru() ? 'Выполнение команды' : 'Run a command',
    file_change: ru() ? 'Изменение файла' : 'Change a file',
    plan: ru() ? 'Согласование плана' : 'Plan approval',
    permission_grant: ru() ? 'Запрос доступа' : 'Access request',
  })[part.subject]
}

export function needsAnswer(decisions: Decisions) {
  return decisions.native.length > 0 || decisions.product.some(item =>
    item.status === 'pending' && (item.kind !== 'question' || !item.late))
}

function ApprovalCard({ item, chatId, commit, disabled }: {
  item: Approval | Exclude<BbProductInteraction, Question>; chatId: string; commit: Commit; disabled: boolean
}) {
  const native = item.kind === 'approval'
  const russian = ru()
  const fix = !native && item.wikiFix
  const wiki = native ? undefined : item.wiki
  const mcp = !native && item.mcp
  const memory = !native && item.memory
  const setup = !native && (item.kind === 'mcp_connect' || item.kind === 'skill_install')
    ? setupCard(item.kind, item.setup) : undefined
  const asked = (!native && item.setup?.fields) || []
  const box = useRef<HTMLDivElement>(null)
  const [typed, setTyped] = useState(false)
  function connect() {
    const inputs = [...box.current?.querySelectorAll<HTMLInputElement>('.setup-keys input') ?? []]
    if (disabled || !inputs.length || inputs.some(input => !input.value.trim())) {return}
    commit({op:'product.decide', chatId, interactionId:item.id, decision:'allow',
      values:Object.fromEntries(inputs.map(input => [input.name, input.value.trim()]))})
  }
  const [scope, setScope] = useState<'this_chat' | 'all_chats'>()
  const needsScope = memory && memory.scope === 'choose'
  const read = native ? readPermission(item) : undefined
  const tool = native && item.subject === 'tool_use'
  const builtInTitle = tool && (
    item.detail === 'skaz_web_search' ? (russian ? 'Разрешить запрос на поиск в интернете?' : 'Allow a web search request?') :
    item.detail === 'skaz_web_read' ? (russian ? 'Разрешить чтение веб-страницы?' : 'Allow reading a web page?') :
    item.detail === 'skaz_skill_install' ? (russian ? 'Разрешить запрос на установку навыка?' : 'Allow a request to install a skill?') :
    item.detail === 'skaz_mcp_propose' ? (russian ? 'Разрешить запрос на подключение приложения?' : 'Allow a request to connect an app?') :
    item.detail === 'skaz_calculate' ? (russian ? 'Выполнить код Python в изолированной среде?' : 'Run Python code in an isolated environment?') : null)
  const title = builtInTitle || (native ? read?.title ?? (russian && tool ? 'Разрешить вызов инструмента?' : titles[item.subject]) :
    fix ? (russian ? 'Исправить страницу «' + item.title + '» в вики' : 'Fix “' + item.title + '” in wiki') :
    setup ? setup.title : wiki ? wikiTitle(wiki, item.title) : mcp ? (russian ? 'Передать данные подключению?' : 'Share data with this connection?') :
      russian && item.kind === 'web_search' ? 'Разрешить поиск в интернете?' : item.title)
  const kind = native ? ({ command: 'command', file_change: 'file', tool_use: 'tool', plan: 'plan',
    permission_grant: 'grant' } as const)[item.subject] : 'tool'
  const card = KIND[kind]
  const command = native && item.subject === 'command'
  // Translate only the fixed bridge explanations. Never discard the query or a provider's custom note.
  const appPrompt = tool && item.reason === 'The agent needs permission to request this action. SKAZ checks the destination and data separately.'
  const webPrompt = tool && item.detail === 'skaz_web_search' && item.reason === 'Web search requires separate permission in SKAZ.'
  const setupPrompt = tool && item.reason === 'Nothing is added yet. SKAZ will show the address and ask you separately.'
  const reason = native ? !read && !appPrompt && !webPrompt && !setupPrompt && item.reason : item.wikiFix?.reason
  const note = appPrompt && item.note === 'This step only lets the agent ask SKAZ. A matching chat permission may already exist.'
    ? (russian ? 'В этом чате уже может действовать подходящее разрешение.' : 'A matching chat permission may already exist.')
    : native && item.note
  const buttons = item.decisions.filter(d => d !== 'allow_chat' || (native ? item.subject === 'tool_use' : !memory))
  const persistent = buttons.some(d => d === 'allow_chat')
  const always = russian ? 'Разрешить всегда в этом чате' : 'Always allow in this chat'
  return <div className="perm perm--act" role="group" aria-label={title} data-kind={kind} data-live="" ref={box}>
    <div className="perm__main">
      <div className="perm__eyebrow"><span className="perm__live" aria-hidden="true" />{russian ? 'Нужно ваше решение' : card.eyebrow}</div>
      <b className="perm__title">{title}</b>
      {read && !persistent && <small className="perm__note">{read.explanation}</small>}
      {tool && (!read || persistent) && <small className="perm__note">
        {russian ? 'Агент получит право только запрашивать эту операцию. ' : 'This only lets the agent request this operation. '}
        {appPrompt ? (russian ? 'SKAZ проверяет получателя и отдельно запрашивает разрешение на передачу данных.'
          : 'SKAZ checks the destination and requests separate permission to share data.')
          : setupPrompt ? (russian ? 'Пока ничего не добавится: SKAZ покажет адрес и спросит вас отдельно.' : item.reason)
          : (russian ? 'На передачу данных нужно отдельное разрешение SKAZ.' : 'Sharing data requires separate permission in SKAZ.')}
        {persistent && (russian ? ' Постоянный доступ действует только для этой операции в текущем чате.'
          : ' This permission applies only to this operation in this chat.')}
      </small>}
      {native && item.subject !== 'tool_use' && <small className="perm__note">{russian ? 'Только этот запрос' : 'Agent permission · Only this request'}</small>}
      {mcp && <>
        <p className="perm__why"><b>{mcp.name}</b> · {mcp.operation}</p>
        <p className="perm__query"><bdi>{mcp.recipient}</bdi> · <bdi>{mcp.connectionId}</bdi></p>
        {mcp.ambiguous && <p role="alert">{russian
          ? 'У нескольких подключений одинаковое имя. Проверьте адрес и идентификатор. Чтобы выбрать другого получателя, отклоните запрос.'
          : 'Several connections share this name. Verify the address and ID. Deny this request to choose a different destination.'}</p>}
        <small className="perm__note">{russian ? 'SKAZ передаст этому подключению указанные аргументы.' : 'SKAZ will send these arguments to this connection.'}
          {persistent && (russian ? ' В этом чате эта операция на указанном подключении сможет выполняться повторно с другими аргументами.'
            : ' In this chat, this operation on this connection may run again with different arguments.')}
        </small>
      </>}
      {setup && <small className="perm__note">{setup.note}</small>}
      {!native && persistent && !mcp && <small className="perm__note">{item.kind === 'web_search' ?
        (russian ? 'Следующие поисковые запросы в этом чате можно будет отправлять в интернет без подтверждения.'
          : 'Further web searches in this chat can run without asking again.') :
        (russian ? 'Разрешение действует только для этой операции в текущем чате.'
          : 'This permission applies only to this operation in this chat.')}</small>}
      {memory && <fieldset className="work-memory">
        <legend>{memory.kind === 'instruction' ? 'Instruction' : 'Fact'} · Stored until you delete it</legend>
        {needsScope ? (['this_chat','all_chats'] as const).map(choice => <label key={choice}>
          <input type="radio" name={'memory-'+item.id} checked={scope === choice} onChange={() => setScope(choice)} disabled={disabled}/>
          {choice === 'this_chat' ? 'Only this chat' : 'All chats'}
        </label>) : memory.scope === 'this_chat' ? 'Only this chat' : 'All chats'}
      </fieldset>}
      {reason && <p className="perm__why">{reason}</p>}
      {mcp && item.detail ? <details className="work-payload">
        <summary className="chat-disclosure"><Icon name="chevron-right" size={14}/>
          <span>{russian ? 'Все аргументы · символов ' : 'All arguments · '}{Array.from(item.detail).length.toLocaleString()}{!russian && ' characters'}</span></summary>
        <pre tabIndex={0}>{item.detail}</pre>
      </details> : fix ? <div className="ap53__diff">
        <div className="ap53__ln" data-m="del"><i aria-hidden="true">−</i><del>{fix.before}</del></div>
        <div className="ap53__ln" data-m="add"><i aria-hidden="true">+</i><ins>{fix.after}</ins></div>
      </div> : !native && item.wiki ? <WikiChange card={item.wiki} title={item.title}/> : !read && !builtInTitle && item.detail && <div className={'perm__query ' + (command ? 'ap53__cmd' : 'ap53__tool')}>
        {command && <span className="ap53__ps" aria-hidden="true">$</span>}<span style={{ whiteSpace: 'pre-wrap' }}>{item.detail}</span>
      </div>}
      {!native && setup && item.setup && <SetupDetails setup={item.setup}/>}
      {!!asked.length && <SetupKeys fields={asked} disabled={disabled} onReady={setTyped} submit={connect}/>}
      {!native && item.webSearch?.query && item.webSearch.query !== item.detail && <div className="perm__query">{item.webSearch.query}</div>}
      {!native && item.webSearch?.rules && <WebRules rules={item.webSearch.rules}/>}
      {!read && note && <small className="perm__note">{note}</small>}
    </div>
    <div className="perm__acts" onKeyDown={event => {
      const deny = event.code === 'KeyN' || event.key.toLowerCase() === 'n'
      if (!deny && event.key !== 'Enter' && event.key !== ' ') {return}
      event.stopPropagation()
      if ((deny || event.key === 'Enter') && event.target === event.currentTarget.querySelector('[data-decision="chat"]')) {
        event.preventDefault()
        return
      }
      if (disabled || event.repeat || event.nativeEvent.isComposing || event.metaKey || event.ctrlKey || event.altKey ||
          event.shiftKey || event.target !== document.activeElement || document.querySelector('[role="dialog"],[role="menu"],.pop')) {
        event.preventDefault()
        return
      }
      if (deny) {
        event.preventDefault()
        event.currentTarget.querySelector<HTMLButtonElement>('[data-decision="deny"]')?.click()
      }
    }}>
      {[...buttons].sort((a, b) => Number(a === 'deny') - Number(b === 'deny') || Number(a === 'allow_chat') - Number(b === 'allow_chat')).map(d => {
        const deny = d === 'deny'
        const chat = d === 'allow_chat'
        const choose = () => {
          if (native && (d === 'allow_once' || deny || chat)) {commit({ op: 'interactions.resolve', chatId, interactionId: item.id, decision: d })}
          if (!deny && asked.length) {connect()}
          else if (!native && d !== 'allow_once' && (deny || !needsScope || scope)) {
            commit({ op: 'product.decide', chatId, interactionId: item.id, decision: d,
              ...(!deny && needsScope && scope && {memoryScope:scope}) })
          }
        }
        const action = deny ? 'deny' : chat ? 'chat' : 'once'
        // A provider can offer a stricter one-use grant than the mock card.
        // Never translate that into broad consent for the whole chat.
        const row = card.acts.find(option => option[0] === action) ?? KIND.tool.acts.find(option => option[0] === action)
        if (!row) {return null}
        const [value, label, style] = row
        return <button type="button" key={d} disabled={disabled || (!deny && ((!!needsScope && !scope) || (!!asked.length && !typed)))}
          aria-keyshortcuts={deny ? 'N' : undefined} onClick={event => {
            if (event.detail <= 1 && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) {choose()}
          }} className={'btn ' + style + ' sm'}
          data-act="perm" data-v={value} data-decision={action}>
          {chat ? always : action === 'once' && fix ? (russian ? 'Исправить в вики' : 'Fix in wiki') :
            action === 'once' && setup ? setup.action : action === 'once' && wiki ? wikiVerb[wiki.action] :
            russian && kind === 'tool' ? (deny ? 'Отклонить' : 'Разрешить один раз') : label}{deny && <kbd>N</kbd>}
        </button>
      })}
    </div>
  </div>
}

/** What a chat's test will be about. Approving it as it is sends the option; any change goes as words. */
function PlanCard({ item, plan: offered, chatId, agent, commit, disabled }: {
  item: Extract<BbProductInteraction, { kind: 'question' }>; plan: BbTestPlan
  chatId: string; agent: string; commit: Commit; disabled: boolean
}) {
  const [plan, setPlan] = useState<KbTestPlan>(() => ({about:offered.about, topics:offered.topics, count:offered.count, types:offered.types}))
  const [wish, setWish] = useState('')
  const [first] = useState(plan)
  const ready = readyPlan(plan)
  const reply = (body: {text:string} | {optionIndex:number}) => {
    if (!disabled) {commit({op:'product.answer', chatId, interactionId:item.id, ...body})}
  }
  function make() {
    if (!ready) {return}
    const changed = wish.trim() || JSON.stringify(ready) !== JSON.stringify(first)
    reply(changed ? {text:planWords(ready, wish)} : {optionIndex:0})
  }
  return <section className="q53" aria-label={'Plan of the test ' + offered.title}>
    {item.late ? <div className="q53__eyebrow">Test plan · your decision goes to {agent} as a new message</div>
      : <div className="q53__eyebrow is-live"><span className="perm__live" aria-hidden="true"/>Test plan · {agent} is waiting for you</div>}
    <b className="q53__title">{offered.title}</b>
    <TestPlan plan={plan} onChange={setPlan} disabled={disabled} max={40}/>
    {offered.knowledge && <p className="tplan-own">Some questions will come from {agent}’s own knowledge, not from your materials.</p>}
    <label className="q53__other tplan-wish"><Icon name="pencil"/>
      <input type="text" disabled={disabled} maxLength={1000} placeholder="Anything else to change…" aria-label="Anything else to change"
        value={wish} onChange={e => setWish(e.target.value)}
        onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing && !e.repeat) {e.preventDefault(); make()} }}/>
      <kbd aria-label="Enter"><Icon name="corner-down-left" size={12}/></kbd></label>
    <div className="tplan-acts">
      <button type="button" className="btn fill sm" disabled={disabled || !ready} onClick={make}>
        Make {plan.count} {plan.count === 1 ? 'question' : 'questions'}</button>
      <button type="button" className="btn ghost sm" disabled={disabled} onClick={() => reply({optionIndex:1})}>Cancel</button>
    </div>
  </section>
}

function QuestionCard({ item, chatId, agent, commit, disabled, composer }: {
  item: Question; chatId: string; agent: string; commit: Commit; disabled: boolean; composer: boolean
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
  if ('purpose' in item && item.purpose === 'study_consent') {
    const question = item.questions[0]
    if (late || !question || item.questions.length !== 1 || question.options.length !== 2 ||
      question.options[0]?.value !== '0' || question.options[1]?.value !== '1') {
      return <div role="alert">Не удалось проверить разрешение на создание теста.</div>
    }
    const decide = (index: 0 | 1) => {
      if (!disabled) {commit({op:'product.answer', chatId, interactionId:item.id, optionIndex:index})}
    }
    return <section className="study-consent" lang="ru" aria-label="Разрешение на создание теста">
      <div className="study-consent__heading"><Icon name="graduation-cap"/>Учебный тест · {agent}</div>
      <p>{question.prompt}</p>
      <small>Разрешение действует только для этого теста.</small>
      <div className="study-consent__actions" onKeyDown={event => {
        if (event.key !== 'Enter' && event.key !== ' ') {return}
        event.stopPropagation()
        if (event.repeat || event.nativeEvent.isComposing || event.metaKey || event.ctrlKey || event.altKey ||
          event.shiftKey || event.target !== document.activeElement || document.querySelector('[role="dialog"],[role="menu"],.pop')) {
          event.preventDefault()
        }
      }}>
        <button type="button" className="btn fill sm" disabled={disabled} onClick={() => decide(0)}>Я согласен</button>
        <button type="button" className="btn ghost sm" disabled={disabled} onClick={() => decide(1)}>Отмена</button>
      </div>
    </section>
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
            {!q.multiSelect && <Icon name="arrow-right" className="q53__go" />}
          </button>
        </li>)}</ol>
        {q.allowFreeText && <label className="q53__other"><Icon name="pencil" />
          <input type="text" disabled={disabled} placeholder="Other answer…" aria-label="Other answer" maxLength={2000}
            value={current?.freeText ?? ''} onChange={e => setValues({ ...values,
              [q.id]: { questionId: q.id, selected: [], freeText: e.target.value },
            })} /><kbd aria-label="Enter"><Icon name="corner-down-left" size={12}/></kbd></label>}
        {(composer || q.options.length > 1) && <p className="q53__hint">{q.options.length > 1 && <>1–{q.options.length} to pick · </>}
          {composer ? 'You can also type your answer in the message field.' : late ? 'your next message also answers it' : 'the agent waits'}</p>}
      </section>
    })}
    <button className="btn fill sm" type="submit" hidden={direct} disabled={disabled || !valid}>Send</button>
  </form>
}

export function Requests(props: Parameters<typeof RequestList>[0]) {
  return <RequestList key={props.chatId} {...props}/>
}

function RequestList({ decisions, chatId, agent, onDecision, sendMessage }: {
  decisions: Decisions; chatId: string; agent: string; onDecision: () => (() => void) | undefined
  sendMessage?: FollowUp
}) {
  const [sending, setSending] = useState(false)
  const [handled, setHandled] = useState<Array<string>>([])
  const busy = useRef(false)
  const pending = [...decisions.native.map(item => ({key:'native:'+item.id,item})),
    ...decisions.product.filter(item => item.status === 'pending').map(item => ({key:'product:'+item.id,item}))]
    .filter(row => !handled.includes(row.key))
  async function commit(request: BbCapabilityRequest) {
    if (busy.current || !('interactionId' in request)) {return}
    const began = performance.now()
    const key = (request.op.startsWith('interactions.') ? 'native:' : 'product:') + request.interactionId
    const source = pending.find(row => row.key === key)?.item
    if (!source) {return}
    busy.current = true
    const cancel = 'late' in source && source.late ? undefined : onDecision()
    setSending(true)
    try {
      const response = await capability(request)
      if (response.kind === 'toolGrantFailed') {
        // The provider accepted the call. Retrying would submit the same decision twice.
        toast(ru() ? 'Разрешено один раз. Не удалось сохранить разрешение для чата'
          : 'Allowed once. Could not save permission for this chat.', 'error')
      }
      if (response.kind === 'message') {
        cancel?.()
        if ('purpose' in source && source.purpose === 'study_consent') {throw new Error('Разрешение истекло. Тест не создан.')}
        if (!sendMessage) {throw new Error('This chat is busy or read-only.')}
        if (response.requestId) {await sendMessage(response.text, response.requestId)}
        else {await sendMessage(response.text)}
      }
      mark('P15', performance.now() - began)
      setHandled(old => [...old, key])
      invalidate('chats')
      if (request.op === 'product.decide' && !('wikiFix' in source && source.wikiFix)) {invalidate('wiki')}
      if (source.kind === 'web_search') {invalidate('focus:' + chatId)}
    } catch (error) { cancel?.(); report(error) } finally { busy.current = false; setSending(false) }
  }
  if (!pending.length) {return null}
  const multiple = pending.length > 1
  return <div className="th__ask" data-multiple={multiple || undefined}>
    {multiple && <span className="work-requests" role="status">{pending.length} requests waiting for your decision</span>}
    <div className="work-decisions" tabIndex={multiple ? 0 : undefined} role={multiple ? 'region' : undefined}
      aria-label={multiple ? 'Pending requests' : undefined}>
      {pending.map(({key,item}) => 'plan' in item && item.plan
        ? <PlanCard key={key} item={item} plan={item.plan} chatId={chatId} agent={agent} disabled={sending} commit={request => void commit(request)} />
        : item.kind === 'question' ? <QuestionCard key={key} item={item} chatId={chatId} agent={agent} disabled={sending}
          composer={textQuestion(decisions) === item.id} commit={request => void commit(request)} />
        : <ApprovalCard key={key} item={item} chatId={chatId} disabled={sending} commit={request => void commit(request)} />)}
    </div>
  </div>
}
