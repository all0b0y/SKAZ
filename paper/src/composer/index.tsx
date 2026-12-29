import { isPageHidden } from '../shared/visibility';
import { openLibrary } from '../shared/library'
import { AnimalLoader } from '../shared/AnimalLoader'
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent, ReactNode, RefObject, TextareaHTMLAttributes } from 'react';
import { get, go, Icon, invalidate, mark, openReader, report, toast, useData, useLook, useRoute } from '../core'
import type { BbAnswerResult, BbChatSnapshot, KbFolder, KbMessageInput, KbPageRef, KbStudyPart, KbTextSelection } from '../types'
import type { Material, Page } from '../materials/catalog'
import { Animals } from './Animals'
import './composer.css'
import { Attach } from './Attach'
import { FocusPanel, useFocus } from './Focus';
import type { Mode } from './Focus';
import { Mentions, Mirror } from './Mentions'
import { agentLabels } from '../settings/accounts'
import { Auth, ChoiceLabel, Picker, usePicker } from './Picker'
import { Plan, usePlan } from './Plan'
import { selectionPrompt } from './selection'
import { chatCommands, FIND, LONGEST_NOTE } from './commands'
import type { ChatCommand } from './commands'
import { Slash, Tools } from './Tools'
import { ToolSetup } from './ToolSetup'
import { Attached } from './Attached'
import { addFiles, failedFile, loadingFile } from './files'
import { Usage } from './Usage'
import { scramble, stopScramble, flyTitle, flyInto } from './reference.js';
import type { Flight } from './reference.js';
import { blank, insertCommand, populated, textMessage, useDraft } from './drafts'
import type { Content, DraftStore, Marked } from './drafts'
import type { Draft } from '../chats/model'
import { useBeside, useNewDraftKey, useOpenChat } from '../chats/beside'
import { compactChat } from '../chats/compaction'
import { buildInput, fieldRef, previewProblem, sourceWarning, unique, useSourcePreview } from './Sources'
import { GO, modes, modeOrder, moveMode } from './paper'
import { findMention, reconcile, refItem } from './references';
import type { Item } from './references';

export type OpenQuestion = {id:string; answer:(text:string) => Promise<BbAnswerResult>}
interface Props { home: boolean, chat?: BbChatSnapshot, adoptable?: boolean, busy: boolean, onSend: (draft: Draft) => Promise<void>, onStop: () => void, queue?: ReactNode, question?:OpenQuestion }
declare global {
  interface WindowEventMap {
    'paper:prompt': CustomEvent<{text:string}>
    'paper:ask': CustomEvent<{text:string}>
    'paper:pin': CustomEvent<Marked>
    'paper:attach': CustomEvent<{chatId:string,items:Array<{id:string,title:string}>,quote?:string}>
  }
}
type Panel = 'focus' | 'picker' | 'tools' | 'attach'
// The route belongs to what the chat stands beside, not to its message field.
const nowhere: Record<string,string> = {}
const emptyInput = (text: string): KbMessageInput => ({ text, mentions:[], quotes:[], attachments:[] })
const clipped = (text:string, max:number) => text.length > max ? text.slice(0,max-1).trimEnd() + '…' : text
function place(old: Content, item: Item, at: number, end: number) {
  const label = fieldRef(item)
  const text = old.text.slice(0,at) + label + ' ' + old.text.slice(end)
  const tokens = old.tokens.flatMap(t => t.start + t.label.length <= at ? [t] :
    t.start >= end ? [{ ...t, start: t.start + text.length - old.text.length }] : [])
  tokens.push({item,start:at,label})
  return { ...old,text,tokens:tokens.sort((a,b) => a.start-b.start) }
}
async function routeItems(p: Record<string,string>): Promise<Array<Item>> {
  const {m,d,p:wiki,title} = p
  if (m) {
    const name = title || (await get<Page<Material>>('/kb/paper/materials',{id:m,limit:1})).items[0]?.title
    if (name) {return [refItem('material',m,name)]}
  } else if (wiki) {
    // The graph sends several pages at once.
    const names = new Map(title ? [[wiki,title]] : (await get<Array<KbPageRef>>('/kb/wiki/catalog',{ids:wiki})).map(x => [x.id,x.title]))
    const items = (title ? [wiki] : wiki.split(',')).flatMap(id => {
      const name = names.get(id)
      return name ? [refItem('wiki',id,name)] : []
    })
    if (items.length) {return items}
  } else if (d) {
    const name = title || (await get<KbStudyPart>('/kb/study/' + encodeURIComponent(d))).title
    return [{...refItem('study',d,name),block:true}]
  } else {return []}
  throw new Error('This reference is no longer available.')
}

/** A line above the field can be closed. A different problem opens it again. */
function Notice({text}: {text:string}) {
  const [closed,close] = useState('')
  if (!text || closed === text) {return null}
  return <div role="alert" className="cmp-alert cmp-alert--x"><span>{text}</span>
    <button type="button" className="ib xs" aria-label="Close this message" onClick={() => close(text)}><Icon name="x"/></button></div>
}

function Pinbar({pin,clear,ask}: {pin:Marked,clear:()=>void,ask:(pin:Marked, kind:NonNullable<Marked['ask']>)=>void}) {
  useEffect(() => {
    const article = Array.from(document.querySelectorAll<HTMLElement>('.msg--asst[data-message-id]'))
      .find(x => x.dataset.messageId === pin.messageId)?.querySelector('.kb-md')
    article?.classList.add('pin-on')
    return () => article?.classList.remove('pin-on')
  }, [pin])
  return <div className="pinbar" role="group" aria-label="Asking about a selection">
    <span className="pinbar__what"><Icon name="pin"/><span>«{clipped(pin.text,64)}»</span><small>answer {pin.index+1}</small></span>
    <button type="button" className="pinbar__q" data-act="pin-q" data-q="explain" onClick={() => ask(pin,'explain')}><Icon name="circle-help"/>Explain more</button>
    <button type="button" className="pinbar__q" data-act="pin-q" data-q="where" onClick={() => ask(pin,'where')}><Icon name="quote"/>Where is this from?</button>
    <button type="button" className="pinbar__q" data-act="pin-q" data-q="wrong" onClick={() => ask(pin,'wrong')}><Icon name="triangle-alert"/>That’s wrong</button>
    <button type="button" className="ib xs" data-act="pin-clear" aria-label="Clear selection" data-tip="Clear (Esc)" onClick={clear}><Icon name="x"/></button>
  </div>
}

function latest(where:'bar'|'pill') {
  return <button type="button" className={'cmp-latest cmp-latest--' + where} data-act="jump" aria-label="Jump to the latest answer"
    data-tip="Latest answer" data-tip-pos={where === 'pill' ? 'left' : undefined}><Icon name="arrow-down"/></button>
}

let introduced = false
function Home({ mode, pick, chat, auth, children }: {
  mode: Mode, pick:(mode: Mode, pointer?: boolean)=>void, chat?: BbChatSnapshot, auth:ReactNode, children:ReactNode
}) {
  const [preview, hover] = useState<Mode>()
  // Provider discovery can finish mid-preview. Keep the controls under the
  // pointer until it leaves the group, then insert the sign-in notice.
  const [holdAuth, deferAuth] = useState(false)
  const look = useLook()
  const bar = useRef<HTMLDivElement>(null)
  const word = useRef<HTMLSpanElement>(null)
  const visible = preview ?? mode
  useLayoutEffect(() => {
    const active = bar.current?.querySelector<HTMLButtonElement>('[aria-checked=true]')
    const ink = bar.current?.querySelector<HTMLElement>('.hm-modes__ink')
    if (!active || !ink) {return}
    const fit = () => {ink.style.width = active.offsetWidth + 'px';ink.style.transform = 'translateX(' + active.offsetLeft + 'px)'}
    fit()
    const watch = new ResizeObserver(fit)
    watch.observe(active)
    return () => watch.disconnect()
  }, [mode])
  useLayoutEffect(() => {
    const node = word.current
    if (!node) {return}
    const start = !introduced && mode === 'library' && !preview && look.motion === 'full'
    introduced = true
    scramble(node,modes[visible].word)
    const timers = start ? ['materials','wiki','agent','library'].map((value,i) =>
      window.setTimeout(() => {
        if (node.isConnected && !isPageHidden() && document.hasFocus() && !bar.current?.matches(':hover')) {scramble(node,value)}
      },1300 + i * 620)) : []
    const stop = () => {
      timers.forEach(clearTimeout)
      stopScramble(node)
      node.textContent = modes[visible].word
      node.dataset.word = modes[visible].word
    }
    window.addEventListener('blur',stop)
    document.addEventListener('paper-visibility',stop)
    return () => {
      stop()
      window.removeEventListener('blur',stop)
      document.removeEventListener('paper-visibility',stop)
    }
  }, [mode,visible,preview,look.motion])
  return <div className="hm hm48" data-mode={visible} data-art="creatures" data-chat={chat?.id}>
    <Animals/>
    {chat && <div className="hm-top"><span className="hm-date"><b>{chat.title}</b><span>· empty chat</span></span></div>}
    <div className="hm-center">
      <h1 className="hm-title" aria-live="polite"><span className="hm-ask">Ask your</span>{' '}<span ref={word} className="hm-word">{modes[visible].word}</span></h1>
      <div className="hm-modes" role="radiogroup" aria-label="Answer from" ref={bar}
        onPointerEnter={() => deferAuth(!auth)}
        onPointerLeave={() => {hover(undefined); deferAuth(false)}}>
        <span className="hm-modes__ink" aria-hidden="true"/>
        {modeOrder.map(v => <button type="button" key={v} className="hm-mode" role="radio" data-act="hm-mode" data-v={v}
          aria-checked={v === mode} tabIndex={v === mode ? 0 : -1}
          onPointerEnter={() => hover(v)} onClick={e => {hover(undefined);pick(v, e.detail > 0)}}
          onKeyDown={e => moveMode(e,v,next => {hover(undefined);pick(next)})}>{modes[v].label}</button>)}
      </div>
      {!holdAuth && auth}
      {children}
    </div>
  </div>
}

type FieldEvents = Required<Pick<TextareaHTMLAttributes<HTMLTextAreaElement>, 'onKeyDown' | 'onSelect' | 'onChange'>>

// Keep the textarea independent of provider and tool refreshes. Each event
// still sees the model, draft and selection from the latest committed editor.
function useFieldEvents(events: FieldEvents) {
  const latest = useRef(events)
  useLayoutEffect(() => {latest.current = events})
  return useMemo<FieldEvents>(() => ({
    onKeyDown: e => latest.current.onKeyDown(e),
    onSelect: e => latest.current.onSelect(e),
    onChange: e => latest.current.onChange(e),
  }), [])
}

interface FieldProps {
  field: RefObject<HTMLTextAreaElement>
  text: string
  className: string
  expanded: boolean
  placeholder: string
  events: FieldEvents
}

const MessageField = memo(function MessageField({field,text,className,expanded,placeholder,events}: FieldProps) {
  // The isolated performance harness optionally counts commits during typing.
  // Never send the field value or any identifiers to the observer.
  useLayoutEffect(() => {
    (globalThis as typeof globalThis & {paperRenderCount?:()=>void}).paperRenderCount?.()
  })
  return <textarea className={className} ref={field} rows={1} aria-label="Message"
    onPointerDown={() => { void window.skazPaper.warmup().catch(() => undefined) }}
    onFocus={() => { void window.skazPaper.warmup().catch(() => undefined) }}
    aria-expanded={expanded} value={text} style={{fieldSizing:'content'}} placeholder={placeholder}
    onKeyDown={events.onKeyDown} onSelect={events.onSelect} onChange={events.onChange}/>
})

function Editor({ home, chat, adoptable, busy, onSend, onStop, queue, question, store, warning }: Props & {store:DraftStore,warning:string}) {
  const route = useRoute()
  const beside = useBeside()
  const p = beside ? nowhere : route.p
  const [left,leave] = useState<string>()
  const about = beside?.about && beside.about.key !== left ? beside.about : undefined
  const field = useRef<HTMLTextAreaElement>(null)
  const cmp = useRef<HTMLDivElement>(null)
  const focusButton = useRef<HTMLButtonElement>(null)
  const [open, panel] = useState<{name: Panel, anchor: HTMLElement}>()
  const [anchor, setAnchor] = useState<HTMLElement | null>(null)
  const [mention, point] = useState<{at:number,q:string,input:HTMLTextAreaElement} | null>(null)
  const [slash, setSlash] = useState<{q:string,anchor:HTMLElement,input:HTMLTextAreaElement}>()
  const [folder, nameFolder] = useState(p.title)
  const {current:draft,pending,recovered} = store.read()
  const setDraft = store.edit
  const promptUsed = beside?.used
  const [prompt] = useState(beside ? beside.prompt : chat ? undefined : p.prompt)
  const [example,suggest] = useState(() => prompt && populated(draft) &&
    (draft.text !== prompt || draft.tokens.length || draft.refs.length || draft.pin) ? prompt : undefined)
  const undoInsert = useRef<{before:Content,after:Content}>()
  useLayoutEffect(() => {
    if (!prompt) {return}
    promptUsed?.()
    const old = store.read().current
    if (!populated(old)) {setDraft({...blank,text:prompt})}
  },[prompt,promptUsed,store,setDraft])
  const [sending, wait] = useState(false)
  const inflight = useRef(false)
  const palette = useRef<string>()
  useLayoutEffect(() => {
    if (!home || chat || p.c || p.ask !== '1' || !p.prompt) {return}
    // Consume this explicit first-row action immediately. Remounting the
    // screen only restores a draft, even if the request has not resolved.
    const current = store.read().current
    if (current.text === p.prompt && !current.refs.length && !current.tokens.length && !current.pin) {palette.current = p.prompt}
    go('chats', {prompt:p.prompt})
  }, [p, home, chat,store])
  const caret = useRef<number | null>(null)
  const rangeEnd = useRef<number>()
  const flight = useRef<{from?:DOMRect, title:string, at:number}>()
  const attachFlights = useRef<Array<Flight>>([])
  useLayoutEffect(() => {
    if (!cmp.current || !attachFlights.current.length) {return}
    flyInto(cmp.current,attachFlights.current,draft.refs.map(item => item.id))
    attachFlights.current = []
  }, [draft.refs])
  const keyTime = useRef(0)
  const language = useData(chat ? 'settings:answers' : null,
    async () => (await get<{output_language:string}>('/kb/paper/language')).output_language, true)
  const picker = usePicker(chat, open?.name === 'picker', adoptable, store)
  const focus = useFocus(chat?.id,p.f ? {id:p.f,kind:'folder',title:folder || 'Folder'} : undefined, store, open?.name === 'focus',chat?.folder_ids)
  const currentPlan = busy && chat?.plan?.ended ? undefined : chat?.plan
  const plan = usePlan(currentPlan, busy, store)
  // The text field is editable before the provider, catalog and search scope
  // have resolved. Keep that separate from having a usable sending context.
  const contextReady = Boolean(focus.ready && !focus.loading && !focus.error && !focus.saving &&
    picker.ready && !picker.loading && !picker.error && !picker.saving && picker.enabled && !picker.blocked &&
    picker.models.data && !picker.models.error && picker.verified !== false && !picker.staged)
  const parts = buildInput(draft,about?.selection)
  // One question goes as a selection. The whole test goes as what is open.
  const openStudy = (study?:Item) => study ? {open_study_id:study.id} : about && !about.selection ? {open_study_id:about.studyId} : {}
  const openNow = (study?:Item) => ({...beside?.context,...openStudy(study)})
  const hasSources = !!(parts.files.length || parts.references.length || parts.input.quotes.length)
  const activeQuestion = useRef(question?.id)
  useLayoutEffect(() => {activeQuestion.current = question?.id}, [question])
  const answering = question && (!draft.replyTo || draft.replyTo === question.id) && !draft.retry &&
    !plan.message && !parts.items.length && !draft.pin && !parts.input.selection &&
    !!parts.input.text && !parts.input.text.startsWith('/') && !/\b(?:https?:\/\/|www\.)/iu.test(parts.input.text) &&
    parts.input.text.length <= 4000 && Array.from(parts.input.text).length <= 2000 ? question : undefined
  const { accountRevision } = picker
  const preview = useSourcePreview(hasSources && !parts.limit && contextReady ? {
    op:'previewSources',chatId:chat?.id,input:parts.input,context:openNow(parts.study),
    providerId:picker.providerId,model:picker.model,reasoning:picker.effort,
    ...(!chat && {scope:{kind:'all'},searchRules:focus.rules}),
  } : undefined, hasSources ? JSON.stringify([openLibrary(),chat && focus.rules,picker.accountId,accountRevision]) : '')
  // Even after the pending draft replaces the field, a slow disk write must
  // not let a previously checked recipient, Focus or plan slip through.
  const destination = JSON.stringify([chat?.id, contextReady, picker.providerId, picker.accountId, accountRevision, picker.model, picker.effort,
    focus.rules, beside?.context, about?.key, plan.message])
  const activeDestination = useRef(destination)
  useLayoutEffect(() => {activeDestination.current = destination}, [destination])
  const openPanel = (name:'focus'|'picker') => {
    const el = cmp.current?.querySelector<HTMLButtonElement>('[data-act='+name+']')
    if (el) {panel({name,anchor:el})}
  }
  const sourceIssue = sourceWarning(parts,preview)
  const extra = preview.data?.pictures_over_limit
  const [attempt, retryNotice] = useState(0)
  const reading = draft.refs.some(loadingFile)
  // The agent service starts after the window. Until it answers, the choice is known but not checked.
  const starting = picker.loading && !picker.error && !picker.models.error
  const settling = starting || reading || (!focus.error && (!focus.ready || focus.loading))
  // Enter before the files are read or the agent is ready sends the same draft as soon as they are.
  // It may only go where it was aimed. A part that had not loaded by then is still open.
  const aim = [JSON.stringify([chat?.id, beside?.context, about?.key, plan.message]), picker.prefs && picker.engine,
    picker.model, picker.effort, picker.accountId, accountRevision, focus.ready && !focus.loading && JSON.stringify(focus.rules)]
  const [held,hold] = useState<{text:string; aim:typeof aim}>()
  if (held && (held.text !== draft.text || held.aim.some((part,i) => part && part !== aim[i]))) {hold(undefined)}
  function removeAttachment(index:number) {
    setDraft(old => {
      const refs = old.refs.filter((_,i) => i !== index)
      return {...old,refs,textOnly:false}
    })
    field.current?.focus()
  }
  const hasText = !!draft.text.trim() || !!draft.refs.length
  const sendable = hasText || (!!plan.message && !sending)
  const state = busy ? sendable ? 'queue' : 'running' : sendable ? 'draft' : 'idle'
  function close() {
    if (open?.name === 'picker') {
      field.current?.focus({preventScroll:true})
    }
    panel(undefined);point(null);setSlash(undefined)
  }
  const toggle = (name:Panel, el:HTMLElement) => {
    palette.current = undefined
    // Whoever opens the menu is about to choose. Do not send to the previous agent meanwhile.
    if (name === 'picker' && !reading) {hold(undefined)}
    point(null)
    setSlash(undefined)
    if (open?.name === name) {close();return}
    panel({name, anchor:el})
  }
  const insert = (cmd:string) => {
    const start = field.current?.selectionStart ?? draft.text.length
    const end = field.current?.selectionEnd ?? start
    const next = insertCommand(draft,cmd,start,!!slash)
    if (next.value.text.length > 100_000) {return toast('Use up to 100,000 characters in one message.')}
    close()
    if (!slash && end > start) {
      const shift = next.value.text.length-draft.text.length
      caret.current = start+shift
      rangeEnd.current = end+shift
    } else {caret.current = next.pos}
    undoInsert.current = {before:draft,after:next.value}
    setDraft(next.value)
  }
  const openChat = useOpenChat()
  const compacting = busy && !!chat?.compacting
  const offered = (command: ChatCommand) => !beside?.without?.includes(command) &&
    (command !== '/compact' || !!chat?.canCompact) && (command !== FIND || !!beside?.find) && (command !== '/dossier' || !!beside?.dossier) &&
    (command !== '/sort' || !!beside?.sort) && (command !== '/watch' || !!beside?.watch)
  const run = (command: ChatCommand) => {
    close()
    setDraft(old => ({...old,text:'',tokens:[]}))
    if (command === '/new') {openChat();return}
    if (command === '/dossier') {beside?.dossier?.();return}
    if (command === '/sort') {beside?.sort?.();return}
    if (command === '/watch') {beside?.watch?.();return}
    if (command === FIND) {
      setDraft(old => ({...old,text:FIND + ' '}))
      caret.current = FIND.length + 1
      return
    }
    if (!chat?.messages.length) {toast('The context is empty: the conversation has not started');return}
    if (command === '/context') {cmp.current?.querySelector<HTMLButtonElement>('[data-act=usage]')?.click();return}
    if (!chat.canCompact) {toast('This agent cannot compact a chat yet.');return}
    if (!compacting) {void compactChat(chat.id)}
  }
  const finder = beside?.find
  const [finding,find] = useState(false)
  /** The words of the field go to a search instead of the agent. They stay in it when nothing came of it. */
  const findPapers = async (words: string, correct?: (text: string) => Promise<boolean>) => {
    const query = words.trim() || (correct ? '' : finder?.usual)
    if (!finder || finder.busy || finding) {return}
    if (!query) {field.current?.focus();toast(correct ? 'Write what to change in the search' : 'Write what to look for');return}
    if (correct && query.length > LONGEST_NOTE) {toast('Make it shorter: up to ' + LONGEST_NOTE + ' characters.');return}
    const value = store.read().current
    close()
    find(true)
    try {
      if (await (correct ?? finder.start)(query) && store.read().current === value) {setDraft({...blank,refs:value.refs})}
    } finally {find(false)}
  }
  const choose = (item:Item) => {
    if (!mention) {return}
    const at = mention.at
    if (item.type === 'folder') {
      if (focus.focus.mode === 'agent' || focus.focus.mode === 'wiki') {return toast('Choose Library or Materials to include a folder.')}
      if (!focus.ready) {return toast('Loading this chat’s focus…')}
      if (!focus.sources.some(s => s.id === item.id)) {
        if (focus.sources.length >= 30) {return toast('Choose up to 30 places.')}
        focus.save({sources_only:true,sources:[...focus.sources,{id:item.id,title:item.title,kind:'folder'}],
          excluded:focus.focus.excluded.filter(x => x.id !== item.id)})
      }
    }
    const end = field.current?.selectionStart ?? at + mention.q.length+1
    const from = document.querySelector('.m50__o[aria-selected=true] b')?.getBoundingClientRect()
    flight.current = {from,title:item.title,at}
    caret.current = at + fieldRef(item).length+1
    setDraft(old => place(old,item,at,end))
    close()
  }
  useEffect(() => {
    if (chat?.id) {return}
    let active = true
    if (p.f && !p.title) {void get<Array<KbFolder>>('/kb/folders',{id:p.f}).then(rows => {
      if (active) {nameFolder(rows[0]?.name)}
    }).catch(report)}
    if (p.m || p.p || p.d) {void routeItems(p).then(items => {
      if (!active) {return}
      setDraft(old => {
        const missing = items.filter(item => !old.tokens.some(t => t.item.type === item.type && t.item.id === item.id))
        if (!missing.length) {return old}
        // Each one goes to the start of the field, so the last one is placed first.
        const next = missing.reduceRight((draft,item) =>
          place(draft,p.readerAnchor && item.type === 'material' ? {...item,readerAnchor:p.readerAnchor} : item,0,0),old)
        caret.current = next.text.length
        return next
      })
    }).catch(report)}
    if (p.prompt || p.f) {field.current?.focus()}
    return () => { active = false }
  }, [chat?.id,p,setDraft])
  const takeFocus = beside?.focus
  useEffect(() => {if (takeFocus) {field.current?.focus({preventScroll:true})}},[takeFocus])
  const send = async (value: Content = draft, quick = false, selection?: KbTextSelection, resumed = false) => {
    palette.current = undefined
    if (resumed) {hold(undefined)}
    const startedAt = Date.now()
    if (inflight.current || store.read().pending || example) {return}
    if (!quick) {retryNotice(n => n+1)}
    if (quick || !value.text) {void store.flush()}
    const command = chat && !quick ? chatCommands.find(c => c.command === value.text.trim().toLowerCase()) : undefined
    if (command && (command.command === '/compact' ? !beside?.without?.includes('/compact') : command.command !== FIND && offered(command.command))) {run(command.command);return}
    const words = value.text.trim()
    if (!quick && finder && (words === FIND || words.startsWith(FIND + ' '))) {void findPapers(words.slice(FIND.length));return}
    if (!quick && value.refs.some(loadingFile)) {hold({text:value.text,aim});return}
    hold(undefined)
    const broken = quick ? undefined : value.refs.find(failedFile)
    if (broken) {return toast('«' + broken.title + '» was not read. Remove it or attach it again.')}
    const includePlan = !quick && !!plan.message
    const prepared = value === draft ? parts : buildInput(value,selection)
    const {input,items,limit,study} = prepared
    const message = !!input.text || !!input.attachments.length
    if (!message && !includePlan) {field.current?.focus();return}
    if (picker.saving || focus.saving) {return toast('Saving your choices. Please try again in a moment.')}
    if (starting) {
      if (quick) {return toast('Checking the model. Try again once it’s ready.', 'info')}
      hold({text:value.text,aim})
      return
    }
    if (picker.error && !quick) {
      // The reason is above the field. Another Send checks the agents again and goes out by itself.
      if (!resumed) {
        picker.retry()
        hold({text:value.text,aim})
      }
      return
    }
    if (!focus.ready) {focus.reload();return toast(focus.error?.message ?? 'Loading this chat’s focus…')}
    if (focus.error || focus.loading) {focus.reload();return toast('Check your focus before sending.')}
    if (!contextReady) {
      const button = cmp.current?.querySelector<HTMLButtonElement>('.pk-btn')
      if (button) {panel({name:'picker',anchor:button})}
      if (picker.blocked) {toast('This provider is off. Choose another model or turn it on here.')}
      else if (picker.verified === false && picker.enabled) {toast('Choose an available model before sending.')}
      else if (picker.error) {report(picker.error)}
      return
    }
    if (items.some(item => item.type !== 'file') && focus.focus.mode === 'agent') {return toast('Remove the references or choose a library focus.')}
    if (limit) {return toast(limit)}
    const libraryId = openLibrary()
    const request: Draft = {
      providerId:picker.providerId, model:picker.model, reasoning:picker.effort, input,
      context:quick ? {...beside?.context} : openNow(study),
      ...(!chat && {scope:{kind:'all'},searchRules:focus.rules}),
    }
    const combined = includePlan && message && !busy
    if (combined) {request.input = {...input,text:plan.message+'\n\n'+input.text}}
    if (request.input.text.length > 100_000) {return toast('Use up to 100,000 characters including plan changes.')}
    let sent = value
    const advance = !quick && message
    inflight.current = true
    wait(true)
    close()
    try {
      if (advance && hasSources) {
        const data = await preview.forSend(request.input.text)
        if (!data || store.read().current !== value || !field.current?.isConnected ||
            destination !== activeDestination.current || libraryId !== openLibrary()) {return}
        if (previewProblem(request.input,data)) {return}
        if (data.revision) {request.input = {...request.input,sources_revision:data.revision}}
      }
      const sameReply = value.retry?.lateText && !includePlan && !items.length && !input.selection && !input.quotes.length &&
        value.retry.payload.input.text === input.text
      const retry = value.retry && (sameReply || JSON.stringify(value.retry.payload) === JSON.stringify(request)) ? value.retry : undefined
      let id = retry?.id ?? crypto.randomUUID()
      let lateText = retry?.lateText
      const target = advance && value === draft ? answering : undefined
      sent = target ? value : {...value,retry:retry ?? {id,payload:request}}
      if (advance) {
        const recording = store.start(sent)
        if (recording) {await recording}
        if (store.read().pending !== sent) {return}
        if (destination !== activeDestination.current || libraryId !== openLibrary()) {
          store.finish(sent,false,false)
          return toast('The selection changed. Check it before sending again.')
        }
      }
      if (includePlan && !combined) {
        await onSend({...request,...(libraryId && {libraryId}),...(accountRevision !== undefined && {accountRevision}),
          input:emptyInput(plan.message),context:{},mode:busy && !compacting ? 'steer' : 'auto',startedAt})
        plan.accepted()
      }
      if (message) {
        if (target) {
          if (activeQuestion.current === target.id) {
            const result = await target.answer(input.text)
            if (result.kind === 'ok') {store.finish(sent,true);return}
            id = result.requestId ?? id
            lateText = result.text
          }
          // The question closed during the draft write or the answer. Record
          // the ordinary send before dispatch without replacing newer typing.
          const redirected = {...value,retry:{id,payload:request,lateText}}
          const recording = store.redirect(sent,redirected)
          sent = redirected
          if (recording) {await recording}
          if (store.read().pending !== sent) {return}
          if (libraryId !== openLibrary()) {throw new Error('The active library changed.')}
        }
        // Both the card and the composer must use the same payload for the same receipt.
        const payload = lateText ? textMessage(lateText) : request
        await onSend({...payload,...(libraryId && {libraryId}),...(accountRevision !== undefined && {accountRevision}),requestId:id,startedAt})
        if (combined) {plan.accepted()}
        if (advance) {store.finish(sent,true)}
        else if (quick) {setDraft(old => old.pin === value.pin ? {...old,pin:undefined} : old)}
      }
    } catch (error) {
      const rejected = error && typeof error === 'object' && 'retain' in error && !error.retain
      if (advance) {store.finish(sent,false,!rejected)}
      else if (quick && !selection) {store.offer(rejected ? value : sent)}
      if (error instanceof Error && 'code' in error && (error.code === 'BB_ACCOUNT_CHANGED' || error.code === 'BB_ACCOUNT_UNAVAILABLE')) {
        invalidate('settings:accounts')
      }
      if (hasSources) {void preview.check()}
      if (error instanceof Error && 'cancelled' in error && error.cancelled === true) {
        toast(document.documentElement.lang.startsWith('ru') ? 'Отправка отменена' : 'Send cancelled')
        return
      }
      report(error)
    } finally {inflight.current=false;wait(false)}
  }
  const paletteSend = useRef(send)
  useLayoutEffect(() => {paletteSend.current = send})
  useEffect(() => {
    const expected = palette.current
    if (!expected || p.ask === '1') {return}
    if (!home || chat || draft.text !== expected || draft.tokens.length || draft.refs.length ||
      focus.error || picker.error || picker.models.error) {
      palette.current = undefined
      return
    }
    if (!picker.ready || !focus.ready || picker.models.loading) {return}
    palette.current = undefined
    if (picker.enabled && !picker.blocked) {void paletteSend.current()}
  }, [p.ask, home, chat, draft, focus.error, focus.ready, picker.error, picker.ready, picker.enabled, picker.blocked, picker.models.error, picker.models.loading])
  useEffect(() => {
    if (held === undefined || settling) {return}
    void paletteSend.current(undefined,false,undefined,true)
  }, [held, settling])
  const ask = (pin: Marked, action: NonNullable<Marked['ask']>) => {
    if (action === 'where') {
      if (pin.cite) {openReader(pin.cite.kind,pin.cite.id,pin.cite.seg)}
      else {toast('There is no citation in this passage.')}
      return
    }
    if (!chat || pin.chatId !== chat.id) {return}
    if (pin.text.length > 8000) {return toast('Select up to 8,000 characters.')}
    const selection: KbTextSelection = { kind:'text', message_id:pin.messageId, text:pin.text, intent:action }
    const text = selectionPrompt(chat, selection, language.data)
    void send({...blank,pin,text},true,selection)
  }
  // A question asked with a button of the page. The draft in the field stays as it is.
  const askNow = (text: string) => {
    if (busy || sending || inflight.current || store.read().pending || example || !contextReady ||
        !field.current?.isConnected || text.length > 100_000 || !text.trim()) {
      store.offer({...blank,text})
      field.current?.focus()
      return
    }
    void send({...blank,text},true)
  }
  // Words said elsewhere are sent when the field is ready. When nothing can be sent, they wait in it.
  const hand = beside?.hand
  const handed = useRef<string>()
  const settled = busy || !!focus.error || !!picker.error || !!picker.models.error ||
    (focus.ready && !focus.loading && !picker.loading && !picker.models.loading && !sending)
  const quickText = useRef(askNow)
  useLayoutEffect(() => {quickText.current = askNow})
  useEffect(() => {
    // The same words can be said again once the first were taken.
    if (!hand) {handed.current = undefined;return}
    if (!settled || handed.current === hand.key) {return}
    handed.current = hand.key
    void hand.take().then(text => { if (text) {quickText.current(text)} }, report)
  }, [hand, settled])
  const quickAsk = useRef(ask)
  const closePopup = useRef(close)
  useLayoutEffect(() => {quickAsk.current = ask;closePopup.current = close})
  useEffect(() => {
    const signal = new AbortController()
    const opts = {signal:signal.signal}
    window.addEventListener('paper:prompt',event => {
      const text = event.detail?.text
      if (typeof text !== 'string') {return}
      if (populated(store.read().current)) {suggest(text);return}
      caret.current = text.length
      setDraft({...blank,text})
      field.current?.focus()
      closePopup.current()
    },opts)
    window.addEventListener('paper:ask',event => {
      if (event.detail?.text) {quickText.current(event.detail.text)}
    },opts)
    window.addEventListener('paper:focus',() => {
      if (focusButton.current) {panel({name:'focus',anchor:focusButton.current})}
    },opts)
    window.addEventListener('paper:pin',event => {
      const pin = event.detail
      if (!pin?.text || !chat?.id || pin.chatId !== chat.id) {return}
      if (pin.ask === 'where') {quickAsk.current(pin,'where');return}
      setDraft(old => ({...old,pin}))
      field.current?.focus()
      if (pin.ask) {quickAsk.current(pin,pin.ask)}
    },opts)
    window.addEventListener('paper:attach',event => {
      const info = event.detail
      if (info?.chatId !== (chat?.id ?? '')) {return}
      const refs = info.items.map(item => ({...refItem('material',item.id,item.title),attachment:true}))
      const quote = info.quote
      if (quote) {
        if (!field.current) {return}
        event.preventDefault()
        palette.current = undefined
        const before = field.current.value
        caret.current = before.length + quote.length + (before && !before.endsWith('\n') ? 1 : 0)
        closePopup.current()
      }
      setDraft(old => ({...old,refs:unique([...old.refs,...refs]),textOnly:refs.length ? false : old.textOnly,
        text:quote ? old.text + (old.text && !old.text.endsWith('\n') ? '\n' : '') + quote : old.text}))
      field.current?.focus()
    },opts)
    return () => signal.abort()
  }, [chat?.id,setDraft,store])
  const changed = (text:string, pos:number) => {
    palette.current = undefined
    const tokens = reconcile(draft.text,text,draft.tokens,pos)
    const next = chat?.id && text.startsWith('/') && /^\/[\w.:-]*$/.test(text) ? text.slice(1) : undefined
    const input = field.current
    const candidate = next === undefined && text.slice(Math.max(0,pos-35),pos).includes('@') ? findMention(text,pos,tokens) : null
    setSlash(input && cmp.current && next !== undefined ? {q:next,input,anchor:cmp.current} : undefined)
    point(input && candidate ? {...candidate,input} : null)
    // A new question must not take over a reply already being written.
    const replyTo = text.trim() ? (draft.text.trim() && draft.replyTo) || question?.id : undefined
    setDraft({...draft,text,tokens,replyTo,textOnly:tokens.length === draft.tokens.length && draft.textOnly})
  }
  const key = (e:KeyboardEvent<HTMLTextAreaElement>) => {
    keyTime.current = e.nativeEvent.timeStamp
    if (e.nativeEvent.isComposing || e.defaultPrevented) {return}
    if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.code === 'KeyZ' && undoInsert.current?.after === draft) {
      e.preventDefault()
      setDraft(undoInsert.current.before)
      undoInsert.current = undefined
      return
    }
    const pos = e.currentTarget.selectionStart
    if ((e.key === 'Backspace' || e.key === 'Delete') && pos === e.currentTarget.selectionEnd) {
      const tok = draft.tokens.find(t => {
        const end = t.start + t.label.length
        return e.key === 'Backspace' ? t.start < pos && (pos <= end || (pos === end + 1 && draft.text[end] === ' ')) :
          t.start <= pos && pos < end
      })
      if (tok) {
        e.preventDefault()
        caret.current = tok.start
        const end = tok.start + tok.label.length
        const after = draft.text[end] === ' ' ? end + 1 : end
        const text = draft.text.slice(0,tok.start) + draft.text.slice(after)
        changed(text,tok.start)
        return
      }
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      if (!e.repeat) {void send()}
    } else if (e.key === 'Escape' && !mention && slash === undefined && !open && draft.pin) {
      e.preventDefault()
      setDraft({...draft,pin:undefined})
    }
  }
  const events = useFieldEvents({
    onKeyDown: key,
    onSelect: e => {
      if (mention && (!e.currentTarget.matches(':focus') || e.currentTarget.selectionStart !== mention.at + mention.q.length + 1)) {point(null)}
    },
    onChange: e => {
      const inputTime = e.nativeEvent.timeStamp
      const start = keyTime.current && inputTime-keyTime.current < 250 ? keyTime.current : inputTime
      keyTime.current = 0
      changed(e.currentTarget.value,e.currentTarget.selectionStart)
      requestAnimationFrame(() => { if (!isPageHidden() && field.current?.isConnected) {mark('P07',performance.now()-start)} })
    },
  })
  useLayoutEffect(() => {
    const input = field.current
    if (!input) {return}
    if (!CSS.supports('field-sizing','content')) {
      input.style.height = 'auto'
      if (input.value) {input.style.height = Math.min(input.scrollHeight,180) + 'px'}
    }
    if (caret.current !== null) {
      input.focus({preventScroll:true})
      input.setSelectionRange(caret.current,rangeEnd.current ?? caret.current)
      rangeEnd.current = undefined
      caret.current = null
    }
    if (flight.current) {
      const { at, title, from } = flight.current
      flight.current = undefined
      flyTitle(cmp.current?.querySelector('[data-start="' + at + '"]') ?? null, from, title)
    }
  }, [draft.text,draft.tokens])
  const clear = () => {setDraft({...draft,pin:undefined});field.current?.focus()}
  const barred = (sending || !!pending || !!example) && state !== 'running'
  const mirrored = !!draft.tokens.length || !!mention
  const auth = picker.none && <Auth where="composer" open={() => go('settings',{tab:'ai'})}/>
  const content = <>
    {!home && <>
      <div className="ch-dock__status" role="status">{plan.message ? <><Icon name="corner-down-left"/><span>
        {hasText ? 'Enter sends your message with the plan changes' : 'Enter sends the plan changes'}{compacting ? ' — the agent reads them after compacting' : busy ? ' — the agent reads them after its current step' : ''}.</span></>
        : answering ? <><Icon name="corner-down-left"/><span>Enter sends your answer to the question.</span></>
        : busy && hasText && <><Icon name="corner-down-left"/><span>Enter queues it — the agent reads it after {compacting ? 'compacting' : 'this answer'}.</span></>}</div>
      {queue}
      {draft.pin && <Pinbar pin={draft.pin} clear={clear} ask={ask}/>}
    </>}
    {!home && auth}
    {held !== undefined && <p role="status" className="cmp-alert">Sends as soon as {reading ? 'the files are read' : agentLabels[picker.engine] + ' is ready'}.</p>}
    {!!picker.error && hasText && !held && !picker.loading && <p role="status" className="cmp-alert">{picker.error.message} Your message is still here. Send it to try again.</p>}
    <Notice text={warning}/>
    <Notice key={attempt} text={sourceIssue}/>
    {typeof extra === 'number' && Number.isSafeInteger(extra) && extra > 0 &&
      <Notice text={'Up to 20 pictures fit in one message. ' + extra + ' will not be sent.'}/>}
    {hasSources && ((preview.data?.requires_visual && preview.data.can_text_only) || draft.textOnly) &&
      <label className="cmp-alert"><input type="checkbox" checked={!!draft.textOnly}
        onChange={e => setDraft({...draft,textOnly:e.currentTarget.checked})}/> Text only · no pictures or frames</label>}
    <Notice text={focus.folderWarning ?? ''}/>
    {open?.name !== 'picker' && picker.enabled && !picker.loading && !picker.saving && picker.verified === false &&
      <div className="cmp-alert" role="status">{picker.models.error?.message ?? picker.accountProblem ?? (picker.refused ?
        'Check the selected account.' : 'Choose a model before sending.')}
        <button type="button" className="btn ghost sm" onClick={() => openPanel('picker')}>Choose model</button>
        {picker.models.error && <button type="button" className="btn ghost sm" onClick={picker.models.reload}>Retry</button>}
      </div>}
    {recovered.map((previous,i) => <div role="status" key={i} className="cmp-recover">
      <span>Unsent · {clipped(previous.text || previous.refs[0]?.title || 'Attachment',80)}</span>
      <button type="button" className="btn line sm" onClick={() => store.recover(i)}>Restore draft</button>
      <button type="button" className="btn ghost sm" onClick={() => {
        store.patch({recovered:recovered.filter((_,n) => n !== i)})
        toast('Draft discarded','info',{label:'Undo',onClick:() => store.patch({recovered:[previous,...store.read().recovered]})})
      }}>Discard</button>
    </div>)}
    {draft.retry && <p role="status" className="cmp-alert">Delivery was not confirmed. Review this draft before retrying.</p>}
    {example && <div className="cmp-example" role="group" aria-label="Use suggested question">
      <p>{example}</p>
      <button type="button" className="btn line sm" onClick={() => {
        setDraft({...blank,text:example});suggest(undefined);field.current?.focus()
        const replacement = store.read().current
        toast('Draft replaced','info',{label:'Undo',onClick:() => {
          const current = store.read()
          if (current.current === replacement) {store.edit(draft)}
          else {store.patch({recovered:[draft,...current.recovered]})}
        }})
      }}>Replace text and remove sources</button>
      <button type="button" className="btn line sm" disabled={draft.text.length+example.length+1>100_000} onClick={() => {setDraft({...draft,text:[draft.text,example].filter(Boolean).join('\n')});suggest(undefined);field.current?.focus()}}>Append and keep sources</button>
      <button type="button" className="btn ghost sm" onClick={() => suggest(undefined)}>Cancel</button>
    </div>}
    <div ref={cmp} data-draft-key={store.key} className={home ? 'cmp cmp--home' : 'cmp'} data-state={state} data-context-ready={contextReady}
      onPaste={e => {
        const files = Array.from(e.clipboardData.files)
        // Office apps put a picture of the text beside the text itself. The words are what was copied.
        if (!files.length || e.clipboardData.types.includes('text/plain')) {return}
        e.preventDefault()
        void addFiles(store,files).catch(report)
      }}>
      {!home && chat && currentPlan && <Plan key={(currentPlan.turnId ?? '') + (busy ? ':live' : ':ended')}
        plan={currentPlan} rows={plan.rows} set={plan.set} busy={busy} waiting={!!chat.waiting_for_user}
        stopped={!busy && ['cancelled','interrupted'].includes(chat.messages.at(-1)?.state ?? '')}/>}
      {!home && !!chat?.messages.length && <Usage chatId={chat.id} canCompact={!!chat.canCompact} compacting={compacting}/>}
      {about && <div className="cmp__mentions"><span className="cmp-mention" data-about=""><Icon name="list-checks"/>{about.label}<small>{about.note}</small>
        <button type="button" aria-label={'Ask without ' + about.label} data-tip="Ask without it" onClick={() => {leave(about.key);field.current?.focus()}}><Icon name="x"/></button></span></div>}
      {!!draft.refs.length && <Attached refs={draft.refs} parts={parts} preview={preview} remove={removeAttachment}/>}
      <ToolSetup text={draft.text}/>
      {mirrored && <Mirror tokens={draft.tokens} text={draft.text} field={field} at={mention?.at} setAnchor={setAnchor}/>}
      <MessageField field={field} text={draft.text} expanded={!!mention} events={events}
        className={'cmp__field' + (mirrored ? ' m50-field' : '') + (draft.tokens.length ? ' m50-has' : '')}
        placeholder={draft.pin ? 'Ask about the selection…' : about ? about.placeholder : home ? modes[focus.focus.mode].ph.replace(' · / for tools','') : beside?.placeholder ?? 'Reply… · @ to reference · / for commands and tools'}/>
      <div className="cmp__bar">
        <button type="button" className="ib sm" data-act="attach" aria-expanded={open?.name === 'attach'} data-tip="Reference a material" aria-label="Reference a material" onClick={e => toggle('attach',e.currentTarget)}><Icon name="plus"/></button>
        <button type="button" ref={focusButton} className="cmp-focus" data-act="focus" aria-expanded={open?.name === 'focus'} data-narrowed={focus.focus.mode !== 'library' || !!focus.sources.length}
          aria-haspopup="dialog" data-tip="Focus — what this chat answers from" onClick={e => toggle('focus',e.currentTarget)}>
          <Icon name="focus"/><span>{focus.label}</span></button>
        <button type="button" className="cmp-skills" data-act="skills" aria-expanded={open?.name === 'tools'} aria-haspopup="dialog" onClick={e => toggle('tools',e.currentTarget)}><Icon name="wrench"/><span>Tools</span></button>
        {beside?.chip}
        <span className="sp"/>
        {finder && <button type="button" className="cmp-skills cmp-find" data-act={finder.correct ? 'x-correct' : 'x-find'} disabled={finder.busy || finding}
          data-tip={finder.correct ? 'Change the search that is at work' : hasText || finder.usual ? 'Look in science catalogues' : 'Write what to look for'}
          onClick={() => void findPapers(draft.text,finder.correct)}><Icon name={finder.correct ? 'pencil' : 'search'}/><span>{finder.correct ? 'Correct the search' : 'Find papers'}</span></button>}
        {!home && latest('bar')}
        <button type="button" className="pk-btn" data-act="picker" aria-expanded={open?.name === 'picker'} aria-haspopup="dialog" aria-label="Agent, model and reasoning" data-tip={picker.via} onClick={e => toggle('picker',e.currentTarget)}>
          <ChoiceLabel picker={picker}/></button>
        {held ? <button type="button" className="cmp-go" data-act="send" data-held="" aria-label="Cancel sending" data-tip="Cancel sending"
          onClick={() => hold(undefined)}><AnimalLoader size="icon"/></button> :
        <button type="button" className="cmp-go" data-act="send" aria-label={GO[state][1]} aria-disabled={state === 'idle' || barred || (state !== 'running' && !contextReady && !starting && !picker.error) || undefined}
          onClick={() => { if (state === 'running') {onStop();} else if (!barred) {void send()} }}><Icon name={GO[state][0]}/></button>}
      </div>
      {!home && latest('pill')}
      {open?.name === 'picker' && <Picker picker={picker} anchor={open.anchor} close={close} busy={busy} onStop={onStop}/>}
      {open?.name === 'focus' && <FocusPanel anchor={open.anchor} state={focus} close={close}/>}
      {open?.name === 'attach' && <Attach anchor={open.anchor} refs={draft.refs} close={close} choose={(refs,sources) => {
        attachFlights.current = sources
        setDraft(old => ({...old,refs:unique([...old.refs,...refs]),textOnly:false}));close();field.current?.focus()
      }}/>}
      {open?.name === 'tools' && <Tools anchor={open.anchor} chatId={chat?.id} close={close} insert={insert}/>}
      {mention && anchor && <Mentions chatId={chat?.id} chain={chat?.chainIds} q={mention.q} anchor={anchor} field={mention.input} close={close} pick={choose}/>}
      {slash && <Slash query={slash.q} anchor={slash.anchor} chatId={chat?.id} close={close} insert={insert} field={slash.input}
        own={chatCommands.flatMap(c => offered(c.command) ? [c.command] : [])} run={run}/>}
    </div>
  </>
  if (!home) {return content}
  return <Home mode={focus.focus.mode} chat={chat} auth={auth} pick={(value, pointer) => {
    focus.mode(value,true)
    if (pointer) {field.current?.focus({preventScroll:true})}
  }}>{content}</Home>
}

export default memo(function Composer(props: Props) {
  const route = useRoute()
  const draftKey = useNewDraftKey()
  const p = draftKey === 'new' ? route.p : nowhere
  const {store,ready,warning} = useDraft(props.chat?.id ?? draftKey)
  useLayoutEffect(() => {
    if (ready) {return}
    const offer = (event:WindowEventMap['paper:ask']) => {
      const text = event.detail?.text
      if (text) {void store.load().then(() => store.offer({...blank,text}))}
    }
    window.addEventListener('paper:ask', offer)
    return () => window.removeEventListener('paper:ask', offer)
  }, [ready,store])
  if (!ready) {return <div className="cmp" data-draft-key={store.key} role="status"><AnimalLoader size="inline"/> Opening draft…</div>}
  return <Editor store={store} warning={warning} key={props.chat?.id ?? JSON.stringify([p.m,p.f,p.p,p.d,p.prompt,p.readerAnchor])} {...props}/>
})
