import { isPageHidden } from '../shared/visibility';
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent, ReactNode, RefObject, TextareaHTMLAttributes } from 'react';
import { get, go, Icon, mark, openReader, report, toast, useData, useLook, useRoute } from '../core'
import type { BbChatSend, BbChatSnapshot, KbFolder, KbMessageInput, KbPageRef, KbQuote, KbStudyPart, KbTextSelection } from '../types'
import type { Material, Page } from '../materials/catalog'
import { Animals } from './Animals'
import './composer.css'
import { Attach } from './Attach'
import { FocusPanel, useFocus } from './Focus';
import type { Mode } from './Focus';
import { Mentions, Mirror } from './Mentions'
import { Auth, ChoiceLabel, Picker, usePicker } from './Picker'
import { Plan, usePlan } from './Plan'
import { selectionPrompt } from './selection'
import { Slash, Tools } from './Tools'
import { Usage } from './Usage'
import { scramble, stopScramble, flyTitle, flyInto } from './reference.js';
import type { Flight } from './reference.js';
import { keepDraft, keptDraft } from './drafts'
import { GO, modes, modeOrder } from './paper'
import { asMention, findMention, reconcile, refItem, tokenLabel } from './references';
import type { Item, Token } from './references';

type Draft = Omit<BbChatSend,'op'|'requestId'|'chatId'>
interface Props { home: boolean, chat?: BbChatSnapshot, adoptable?: boolean, busy: boolean, onSend: (draft: Draft) => Promise<void>, onStop: () => void, queue?: ReactNode }
interface Marked { text: string, messageId: string, chatId: string, index: number, ask?: 'explain' | 'where' | 'wrong', cite?: { kind:'material'|'wiki', id:string, seg?:string } }
declare global {
  interface WindowEventMap {
    'paper:prompt': CustomEvent<{text:string}>
    'paper:pin': CustomEvent<Marked>
    'paper:attach': CustomEvent<{chatId:string,items:Array<{id:string,title:string}>,quote?:string}>
  }
}
interface Content { text:string, tokens:Array<Token>, refs:Array<Item>, pin?:Marked }
type Panel = 'focus' | 'picker' | 'tools' | 'attach'
const blank: Content = { text:'', tokens:[], refs:[] }
const emptyInput = (text: string): KbMessageInput => ({ text, mentions:[], quotes:[], attachments:[] })
const clipped = (text:string, max:number) => text.length > max ? text.slice(0,max-1).trimEnd() + '…' : text
const fieldRef = (item: Item) => tokenLabel(item.short ?? item.title, item.type === 'chat' ? 26 : 28)

function unique(rows: Array<Item>) {
  return Array.from(new Map(rows.map(row => [row.type + ':' + row.id, row])).values())
}
// The next draft can be typed before BB acknowledges an existing chat send.
// A failed send restores the original content without throwing that new text away.
function restore(sent:Content, fresh:Content): Content {
  if (fresh === blank) {return sent}
  const prefix = sent.text + (sent.text && fresh.text ? '\n' : '')
  return {text:prefix + fresh.text,
    tokens:[...sent.tokens,...fresh.tokens.map(t => ({...t,start:t.start+prefix.length}))],
    refs:unique([...sent.refs,...fresh.refs]), pin:fresh.pin ?? sent.pin}
}
function place(old: Content, item: Item, at: number, end: number) {
  const label = fieldRef(item)
  const text = old.text.slice(0,at) + label + ' ' + old.text.slice(end)
  const tokens = old.tokens.flatMap(t => t.start + t.label.length <= at ? [t] :
    t.start >= end ? [{ ...t, start: t.start + text.length - old.text.length }] : [])
  tokens.push({item,start:at,label})
  return { ...old,text,tokens:tokens.sort((a,b) => a.start-b.start) }
}
async function routeItem(p: Record<string,string>): Promise<Item | undefined> {
  const {m,d,p:wiki,title} = p
  if (m) {
    const name = title || (await get<Page<Material>>('/kb/paper/materials',{id:m,limit:1})).items[0]?.title
    if (name) {return refItem('material',m,name)}
  } else if (wiki) {
    const name = title || (await get<Array<KbPageRef>>('/kb/wiki/catalog',{ids:wiki})).find(x => x.id === wiki)?.title
    if (name) {return refItem('wiki',wiki,name)}
  } else if (d) {
    const name = title || (await get<KbStudyPart>('/kb/study/' + encodeURIComponent(d))).title
    return {...refItem('study',d,name),block:true}
  } else {return undefined}
  throw new Error('This reference is no longer available.')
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
function Home({ mode, pick, ask, chat, auth, children }: {
  mode: Mode, pick:(mode: Mode)=>void, ask:(question:string)=>void, chat?: BbChatSnapshot, auth:ReactNode, children:ReactNode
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
        {modeOrder.map((v,i) => <button type="button" key={v} className="hm-mode" role="radio" data-act="hm-mode" data-v={v}
          aria-checked={v === mode} onPointerEnter={() => hover(v)} onClick={() => {hover(undefined);pick(v)}}
          onKeyDown={e => {
            const next = modeOrder[(i+(e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0)+modeOrder.length)%modeOrder.length]
            if (next && next !== v) { e.preventDefault(); hover(undefined); pick(next) }
          }}>{modes[v].label}</button>)}
      </div>
      {!holdAuth && auth}
      {children}
      <div className="hm-chips">{modes[mode].chips.map(question =>
        <button type="button" className="chip line" data-act="chip" key={question} onClick={() => ask(question)}><Icon name="sparkle"/>{question}</button>)}</div>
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
  return <textarea className={className} ref={field} rows={1} aria-label="Message" maxLength={100_000}
    onPointerDown={() => { void window.skazPaper.warmup().catch(() => undefined) }}
    onFocus={() => { void window.skazPaper.warmup().catch(() => undefined) }}
    aria-expanded={expanded} value={text} style={{fieldSizing:'content'}} placeholder={placeholder}
    onKeyDown={events.onKeyDown} onSelect={events.onSelect} onChange={events.onChange}/>
})

function Editor({ home, chat, adoptable, busy, onSend, onStop, queue }: Props) {
  const {p} = useRoute()
  const field = useRef<HTMLTextAreaElement>(null)
  const cmp = useRef<HTMLDivElement>(null)
  const focusButton = useRef<HTMLButtonElement>(null)
  const [open, panel] = useState<{name: Panel, anchor: HTMLElement}>()
  const [anchor, setAnchor] = useState<HTMLElement | null>(null)
  const [mention, point] = useState<{at:number,q:string,input:HTMLTextAreaElement} | null>(null)
  const [slash, setSlash] = useState<{q:string,anchor:HTMLElement,input:HTMLTextAreaElement}>()
  const [folder, nameFolder] = useState(p.title)
  const draftKey = chat?.id ?? 'new'
  const [draft, setDraft] = useState<Content>(() => p.prompt ? {...blank,text:p.prompt} : keptDraft<Content>(draftKey) ?? blank)
  const latestDraft = useRef(draft)
  useEffect(() => {
    latestDraft.current = draft
    const kept = {...draft,pin:undefined}
    keepDraft(draftKey,kept,!draft.text.trim() && !draft.refs.length && !draft.tokens.length)
  }, [draftKey,draft])
  // A first message moves to its new chat and unmounts this editor before its state can clear.
  const forgetSent = (value: Content) => { if (latestDraft.current === value) {keepDraft(draftKey,undefined,true)} }
  const [sending, wait] = useState(false)
  const inflight = useRef(false)
  const palette = useRef<string>()
  useLayoutEffect(() => {
    if (!home || chat || p.c || p.ask !== '1' || !p.prompt) {return}
    // Consume this explicit first-row action immediately. Remounting the
    // screen only restores a draft, even if the request has not resolved.
    palette.current = p.prompt
    go('chats', {prompt:p.prompt})
  }, [p, home, chat])
  const caret = useRef<number | null>(null)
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
  const picker = usePicker(chat, open?.name === 'picker', adoptable)
  const focus = useFocus(chat?.id,p.f ? {id:p.f,kind:'folder',title:folder || 'Folder'} : undefined)
  const currentPlan = busy && chat?.plan?.ended ? undefined : chat?.plan
  const plan = usePlan(currentPlan, busy)
  // The text field is editable before the provider, catalog and search scope
  // have resolved. Keep that separate from having a usable sending context.
  const contextReady = Boolean(focus.ready && !focus.loading && !focus.error && !focus.saving &&
    picker.ready && !picker.loading && !picker.error && !picker.saving && picker.enabled && !picker.blocked &&
    picker.models.data && !picker.models.error)
  const hasText = !!draft.text.trim() || !!draft.refs.length
  const sendable = hasText || (!!plan.message && !sending)
  const state = busy ? sendable ? 'queue' : 'running' : sendable ? 'draft' : 'idle'
  function close() {panel(undefined);point(null);setSlash(undefined)}
  const toggle = (name:Panel, el:HTMLElement) => {
    palette.current = undefined
    point(null)
    setSlash(undefined)
    panel(open?.name === name ? undefined : { name, anchor:el })
  }
  const insert = (cmd:string) => {
    close()
    caret.current = cmd.length+1
    setDraft(old => ({...old,text:cmd+' ',tokens:[]}))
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
    if (p.m || p.p || p.d) {void routeItem(p).then(item => {
      if (!item || !active) {return}
      setDraft(old => {
        if (old.tokens.some(t => t.item.type === item.type && t.item.id === item.id)) {return old}
        const next = place(old,item,0,0)
        caret.current = next.text.length
        return next
      })
    }).catch(report)}
    if (p.prompt || p.f) {field.current?.focus()}
    return () => { active = false }
  }, [chat?.id,p])
  const send = async (value: Content = draft, quick = false, selection?: KbTextSelection) => {
    palette.current = undefined
    if (inflight.current) {return}
    const includePlan = !quick && !!plan.message
    const items = unique([...value.refs,...value.tokens.map(t => t.item)])
    const text = value.text.trim() || value.refs.filter(x => !x.attachment).map(fieldRef).join(' ')
    const message = !!text || items.some(x => x.attachment)
    if (!message && !includePlan) {field.current?.focus();return}
    if (picker.saving || focus.saving) {return toast('Saving your choices. Please try again in a moment.')}
    if (!focus.ready) {focus.reload();return toast(focus.error?.message ?? 'Loading this chat’s focus…')}
    if (!picker.ready || !picker.enabled || picker.blocked) {
      const button = cmp.current?.querySelector<HTMLButtonElement>('.pk-btn')
      if (button) {panel({name:'picker',anchor:button})}
      if (picker.blocked) {toast('This provider is off. Choose another model or turn it on here.')}
      else if (picker.error) {report(picker.error)}
      return
    }
    if (items.length && focus.focus.mode === 'agent') {return toast('Remove the references or choose a library focus.')}
    const mentions = items.filter(x => x.type !== 'folder' && !x.attachment && !x.block).map(asMention)
    const attachments = items.filter(x => x.attachment).map(x => x.id)
    if (mentions.length > 50 || attachments.length > 50) {return toast('Choose up to 50 references and 50 files per message.')}
    if (text.length > 100_000) {return toast('Use up to 100,000 characters in one message.')}
    const quotes: Array<KbQuote> = value.pin && !selection ? [{source:'chat',id:value.pin.chatId,message_id:value.pin.messageId,text:value.pin.text.slice(0,8000)}] : []
    const selected = items.find(x => x.block)
    const request: Draft = {
      providerId:picker.providerId, model:picker.model, reasoning:picker.effort,
      input:{text, mentions, attachments, quotes, ...(selection && {selection})}, context:selected ? {open_study_id:selected.id} : {},
    }
    if (!chat) {
      request.scope = {kind:'all'}
      request.searchRules = focus.rules
    }
    const advance = !!chat && !quick && message
    if (advance) {setDraft(blank)}
    inflight.current = true
    wait(true)
    close()
    try {
      if (includePlan && message && !busy) {
        await onSend({
          ...request,
          input: { ...request.input, text: plan.message + '\n\n' + request.input.text },
        })
        plan.accepted()
        if (!quick) {forgetSent(value)}
        if (!advance) {setDraft(old => {
          if (quick) {return old.pin === value.pin ? {...old,pin:undefined} : old}
          return old === value ? blank : old
        })}
      } else {
        if (includePlan) {
          await onSend({...request,input:emptyInput(plan.message),context:{},mode:busy ? 'steer' : 'auto'})
          plan.accepted()
        }
        if (message) {
          await onSend(request)
          if (!quick) {forgetSent(value)}
          if (!advance) {setDraft(old => {
            if (quick) {return old.pin === value.pin ? {...old,pin:undefined} : old}
            return old === value ? blank : old
          })}
        }
      }
    } catch (error) {
      if (advance) {setDraft(fresh => restore(value,fresh))}
      report(error)
    }
    finally {inflight.current=false;wait(false)}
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
  const quickAsk = useRef(ask)
  useLayoutEffect(() => {quickAsk.current = ask})
  useEffect(() => {
    const signal = new AbortController()
    const opts = {signal:signal.signal}
    window.addEventListener('paper:prompt',event => {
      const text = event.detail?.text
      if (typeof text !== 'string') {return}
      caret.current = text.length
      setDraft(old => ({...old,text,tokens:[]}))
      field.current?.focus()
      close()
    },opts)
    window.addEventListener('paper:focus',() => {
      if (focusButton.current) {panel({name:'focus',anchor:focusButton.current})}
    },opts)
    window.addEventListener('paper:pin',event => {
      const pin = event.detail
      if (!pin?.text || !chat?.id || pin.chatId !== chat.id) {return}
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
        close()
      }
      setDraft(old => ({...old,refs:unique([...old.refs,...refs]),
        text:quote ? old.text + (old.text && !old.text.endsWith('\n') ? '\n' : '') + quote : old.text}))
      field.current?.focus()
    },opts)
    return () => signal.abort()
  }, [chat?.id])
  const changed = (text:string, pos:number) => {
    palette.current = undefined
    const tokens = reconcile(draft.text,text,draft.tokens)
    const next = text.startsWith('/') && /^\/[\w.:-]*$/.test(text) ? text.slice(1) : undefined
    const input = field.current
    const candidate = next === undefined && text.slice(Math.max(0,pos-35),pos).includes('@') ? findMention(text,pos,tokens) : null
    setSlash(input && cmp.current && next !== undefined ? {q:next,input,anchor:cmp.current} : undefined)
    point(input && candidate ? {...candidate,input} : null)
    setDraft({...draft,text,tokens})
  }
  const key = (e:KeyboardEvent<HTMLTextAreaElement>) => {
    keyTime.current = e.nativeEvent.timeStamp
    if (e.nativeEvent.isComposing || e.defaultPrevented) {return}
    const pos = e.currentTarget.selectionStart
    if ((e.key === 'Backspace' || e.key === 'Delete') && pos === e.currentTarget.selectionEnd) {
      const tok = draft.tokens.find(t => e.key === 'Backspace' ? t.start < pos && t.start+t.label.length >= pos : t.start === pos)
      if (tok) {
        e.preventDefault()
        caret.current = tok.start
        changed(draft.text.slice(0,tok.start) + draft.text.slice(tok.start+tok.label.length).replace(/^ /,''),tok.start)
        return
      }
    }
    if (e.key === 'Enter' && !e.shiftKey && !mention) {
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
      input.setSelectionRange(caret.current,caret.current)
      caret.current = null
    }
    if (flight.current) {
      const { at, title, from } = flight.current
      flight.current = undefined
      flyTitle(cmp.current?.querySelector('[data-start="' + at + '"]') ?? null, from, title)
    }
  }, [draft.text,draft.tokens])
  const clear = () => {setDraft({...draft,pin:undefined});field.current?.focus()}
  const barred = sending && state !== 'running'
  const mirrored = !!draft.tokens.length || !!mention
  const auth = picker.none && <Auth where="composer" open={() => go('settings',{tab:'ai'})}/>
  const content = <>
    {!home && <>
      <div className="ch-dock__status" role="status">{plan.message ? <><Icon name="corner-down-left"/><span>
        {hasText ? 'Enter sends your message with the plan changes' : 'Enter sends the plan changes'}{busy ? ' — the agent reads them after its current step' : ''}.</span></>
        : busy && hasText && <><Icon name="corner-down-left"/><span>Enter queues it — the agent reads it after this answer.</span></>}</div>
      {queue}
      {draft.pin && <Pinbar pin={draft.pin} clear={clear} ask={ask}/>}
    </>}
    {!home && auth}
    <div ref={cmp} className={home ? 'cmp cmp--home' : 'cmp'} data-state={state} data-context-ready={contextReady}>
      {!home && chat && currentPlan && <Plan key={(currentPlan.turnId ?? '') + (busy ? ':live' : ':ended')}
        plan={currentPlan} rows={plan.rows} set={plan.set} busy={busy} waiting={!!chat.waiting_for_user}
        stopped={!busy && chat.messages.at(-1)?.state === 'cancelled'}/>}
      {!home && chat && <Usage chatId={chat.id}/>}
      {!!draft.refs.length && <div className="cmp__mentions">{draft.refs.map((item,i) =>
        <span className="cmp-mention" key={item.id}><Icon name={item.icon}/>{item.title}
          <button type="button" data-act="mention-del" data-i={i} aria-label="Remove" onClick={() => setDraft({...draft,refs:draft.refs.filter(x => x !== item)})}><Icon name="x"/></button></span>)}</div>}
      {mirrored && <Mirror tokens={draft.tokens} text={draft.text} field={field} at={mention?.at} setAnchor={setAnchor}/>}
      <MessageField field={field} text={draft.text} expanded={!!mention} events={events}
        className={'cmp__field' + (mirrored ? ' m50-field' : '') + (draft.tokens.length ? ' m50-has' : '')}
        placeholder={draft.pin ? 'Ask about the selection…' : modes[focus.focus.mode].ph}/>
      <div className="cmp__bar">
        <button type="button" className="ib sm" data-act="attach" aria-expanded={open?.name === 'attach'} data-tip="Reference a material" aria-label="Reference a material" onClick={e => toggle('attach',e.currentTarget)}><Icon name="plus"/></button>
        <button type="button" ref={focusButton} className="cmp-focus" data-act="focus" aria-expanded={open?.name === 'focus'} data-narrowed={focus.focus.mode !== 'library' || !!focus.sources.length}
          aria-haspopup="dialog" data-tip="Focus — what this chat answers from" onClick={e => toggle('focus',e.currentTarget)}>
          <Icon name="focus"/><span>{focus.label}</span></button>
        <button type="button" className="cmp-skills" data-act="skills" aria-expanded={open?.name === 'tools'} aria-haspopup="dialog" onClick={e => toggle('tools',e.currentTarget)}><Icon name="wrench"/><span>Tools</span></button>
        <span className="sp"/>
        {!home && latest('bar')}
        <button type="button" className="pk-btn" data-act="picker" aria-expanded={open?.name === 'picker'} aria-haspopup="dialog" aria-label="Agent, model and reasoning" data-tip={picker.via} onClick={e => toggle('picker',e.currentTarget)}>
          <ChoiceLabel picker={picker}/></button>
        <button type="button" className="cmp-go" data-act="send" aria-label={GO[state][1]} aria-disabled={state === 'idle' || barred || undefined}
          onClick={() => { if (state === 'running') {onStop();} else if (!barred) {void send()} }}><Icon name={GO[state][0]}/></button>
      </div>
      {!home && latest('pill')}
      {open?.name === 'picker' && <Picker picker={picker} anchor={open.anchor} close={close}/>}
      {open?.name === 'focus' && <FocusPanel anchor={open.anchor} state={focus} close={close}/>}
      {open?.name === 'attach' && <Attach anchor={open.anchor} refs={draft.refs} close={close} choose={(refs,sources) => {
        attachFlights.current = sources
        setDraft(old => ({...old,refs}));close();field.current?.focus()
      }}/>}
      {open?.name === 'tools' && <Tools anchor={open.anchor} chatId={chat?.id} close={close} insert={insert}/>}
      {mention && anchor && <Mentions q={mention.q} anchor={anchor} field={mention.input} close={close} pick={choose}/>}
      {slash && <Slash query={slash.q} anchor={slash.anchor} chatId={chat?.id} close={close} insert={insert} field={slash.input}/>}
    </div>
  </>
  if (!home) {return content}
  return <Home mode={focus.focus.mode} chat={chat} auth={auth} pick={value => {focus.mode(value,true); field.current?.focus()}}
    ask={text => void send({...draft,text,tokens:[]},true)}>{content}</Home>
}

export default memo(function Composer(props: Props) {
  const { p } = useRoute()
  return <Editor key={props.chat?.id ?? JSON.stringify([p.m,p.f,p.p,p.d,p.prompt])} {...props}/>
})
