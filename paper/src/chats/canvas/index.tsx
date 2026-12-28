import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { A2uiSurface } from '@a2ui/react'
import { MessageProcessor, peekValue } from '@a2ui/web_core'
import type { ProcessableMessage } from '@a2ui/web_core'
import type { KbCanvasBlock } from '../../types'
import { LocalMarkdown } from '../../shared/localMarkdown'
import { AnimalLoader } from '../../shared/AnimalLoader'
import { Icon } from '../../shared/SpriteIcon'
import { repairText } from '../repair'
import { catalog } from './catalog'
import { CanvasReader, prepareView, snapshot } from './document'
import type { Document } from './document'
import { CATALOG_ID, Draft, runtimeComponent } from './schema'
import type { Component } from './schema'
import { LocalCanvas, useCanvasLanguage, useCanvasSession, useCanvasTurnId } from './state'
import type { Session } from './state'
import './canvas.css'

const SURFACE = 'canvas'
const focusable = 'input,button,[tabindex]'
function createRuntime() {
  const processor = new MessageProcessor([catalog], undefined,
    { version: '1.0', reportErrorsOnly: true, errorHandler: () => undefined })
  processor.processMessages([{ version: '1.0', createSurface: { surfaceId: SURFACE, catalogId: CATALOG_ID } }])
  const surface = [...processor.model.surfacesMap.values()][0]
  return { processor, surface, sent: new Map<string, Component>(), leases: 0 }
}

// During the live → checked commit React prepares the replacement before unmounting the old view.
// Share the processor through that commit only. Unmounted history never keeps reactive subscriptions.
const active = new WeakMap<Session, ReturnType<typeof createRuntime>>()

type Runtime = ReturnType<typeof createRuntime>
function mount(node:HTMLDivElement | null,session:Session,state:Runtime) {
  if (!node) {return}
  active.set(session,state)
  state.leases++
  session.snapshot = () => snapshot(node)
  return () => {
    if (session.edits.size || session.views.size || session.adjusted) {session.lastText = snapshot(node)}
    else {session.lastText = undefined}
    session.snapshot = undefined
    const target = document.activeElement
    if (target && node.contains(target)) {
      const owner = target.closest('[data-control]')
      session.focus = {id:owner?.getAttribute('data-control') ?? '',index:[...(owner ?? node).querySelectorAll(focusable)].indexOf(target)}
    }
    session.scroll = [...node.querySelectorAll('.b54-tw,.cv-tabs [role=tablist]')].map(el => el.scrollLeft)
    state.leases--
    queueMicrotask(() => {
      if (!state.leases && active.get(session) === state) {
        active.delete(session)
        session.focus = undefined
      }
    })
  }
}

function reconcile(doc:Document,session:Session,state:Runtime,view:ReturnType<typeof prepareView>) {
  session.adjusted = view.invalid.length > 0
  for (const [id,change] of session.edits) {
    const binding = view.entries.get(id)
    if (binding && binding.signature !== change.signature) {session.edits.delete(id)}
  }
  const messages: Array<ProcessableMessage> = []
  const data = JSON.stringify(view.data)
  if (!state.surface || data !== JSON.stringify(peekValue(state.surface.dataModel.getSignal('/')))) {
    messages.push({ version:'1.0',updateDataModel:{surfaceId:SURFACE,path:'/',value:view.data} })
  }
  const changed = doc.components.filter(component => {
    const previous = state.sent.get(component.id)
    if (previous === component) {return false}
    state.sent.set(component.id,component)
    return !previous || JSON.stringify(previous) !== JSON.stringify(component)
  })
  if (changed.length) {messages.push({ version:'1.0',updateComponents:{surfaceId:SURFACE,components:changed.map(runtimeComponent)} })}
  if (messages.length) {state.processor.processMessages(messages)}
}

function restoreView(node:HTMLDivElement | null, session:Session) {
  if (!node) {return}
  const focus = session.focus
  const scroll = session.scroll
  if (focus || scroll) {
    const restore = () => {
      if (!node.isConnected) {return}
      const owner = focus?.id ? [...node.querySelectorAll('[data-control]')].find(el => el.getAttribute('data-control') === focus.id) : node
      if (focus && document.activeElement === document.body) {
        owner?.querySelectorAll<HTMLElement>(focusable)[focus.index]?.focus({preventScroll:true})
      }
      node.querySelectorAll('.b54-tw,.cv-tabs [role=tablist]').forEach((el,i) => {el.scrollLeft = scroll?.[i] ?? 0})
    }
    restore()
    queueMicrotask(restore)
    session.focus = undefined
    session.scroll = undefined
  }
}

export function Surface({ doc, session }: { doc: Document; session: Session }) {
  const state = useMemo(() => active.get(session) ?? createRuntime(), [session])
  const content = useMemo(() => state.surface && <A2uiSurface surface={state.surface} />, [state])
  const root = useRef<HTMLDivElement>(null)
  const view = useMemo(() => prepareView(doc,session), [doc,session])
  const ru = useCanvasLanguage() === 'ru'
  const current = useRef(view.edit)
  const local = useMemo(() => ({ session, edit: (...args: Parameters<typeof view.edit>) => current.current(...args) }), [session])
  useLayoutEffect(() => mount(root.current,session,state), [session,state])
  useLayoutEffect(() => {
    current.current = view.edit
    reconcile(doc,session,state,view)
    restoreView(root.current,session)
  }, [doc,session,state,view])
  return <LocalCanvas.Provider value={local}><LocalMarkdown.Provider value>
    <div ref={root} className="cv-content">
      {content}
      {view.invalid.length > 0 && <p className="cv-hidden-note" role="status">
        {ru ? 'Исправлены недопустимые значения' : 'Adjusted invalid values'}
        {view.invalid.map(({id,before,after}) => <span key={id}> · {id} {before}
          <span role="img" aria-label={ru ? 'заменено на' : 'changed to'}><Icon name="arrow-right" className="cv-change" size={13}/></span>
          {after}</span>)}
      </p>}
    </div>
  </LocalMarkdown.Provider></LocalCanvas.Provider>
}

type Address = {canvasIndex?: number; chatId?: string; blockId?: string}
export function CanvasNotice({canvasIndex=0,chatId,blockId,data,issues=[],incomplete=false,empty=false,hidden=0}: Address & {
  data?: () => string; issues?: Array<string>; incomplete?: boolean; empty?: boolean; hidden?: number
}) {
  const ru = useCanvasLanguage() === 'ru'
  const turnId = useCanvasTurnId()
  const [missing,setMissing] = useState(false)
  const count = Math.max(hidden,issues.length)
  if (!count && !incomplete && !empty) {return null}
  const title = incomplete ? (ru ? 'Холст не завершён' : 'This canvas is incomplete')
    : empty ? (ru ? 'Не удалось показать холст' : 'This canvas could not be drawn')
      : (ru ? 'Пропущено элементов' : 'Omitted items') + ' · ' + count
  const details = issues.slice(0,6).join(', ')
  const description = ru ? details.replaceAll('Choice values must be unique','варианты должны отличаться')
    .replaceAll('Invalid data','некорректные данные')
    .replaceAll('Text exceeds 4000 characters','текст длиннее 4000 символов') : details
  function requestRepair() {
    const id = [turnId,blockId].filter(Boolean).join(' / ')
    const target = '#' + (canvasIndex + 1) + (id ? ' (' + id + ')' : '')
    const request = (ru ? 'Исправь только холст ' : 'Please fix only canvas ') + target + '. ' + title
      + (description ? ' · ' + description : '') + '.'
    const quote = repairText(request, data?.() ?? '', ru)
    const event = new CustomEvent('paper:attach',{cancelable:true,detail:{chatId,items:[],quote}})
    setMissing(window.dispatchEvent(event))
  }
  return <div className="cv-hidden-note">
    <p role="status">{title}{description && ' · ' + description}</p>
    {chatId && <button type="button" className="btn sm" onClick={requestRepair}>
      {ru ? 'Попросить исправить' : 'Ask to fix'}</button>}
    {missing && <p role="alert">{ru ? 'Поле ввода недоступно' : 'The message field is unavailable.'}</p>}
  </div>
}

export function ReadyCanvas({block,raw,canvasIndex=0,hidden,warning,session,...address}: Address & {
  block: KbCanvasBlock; raw?: string | null; hidden?: number; warning?: string | null; session?: Session
}) {
  const local = useCanvasSession(session ? undefined : canvasIndex)
  const doc = useMemo(() => {
    const draft = new Draft()
    draft.add(block.components)
    const components = draft.tree(block.data_model ?? {})
    return {components,data:block.data_model ?? {},issues:[...draft.issues,...(warning ? [warning] : [])]}
  }, [block,warning])
  return <div className="cv">
    {doc.components.length > 0 && <Surface doc={doc} session={session ?? local}/>}
    <CanvasNotice {...address} data={() => raw || JSON.stringify([{updateDataModel:{value:doc.data}},
      {updateComponents:{components:block.components}}])} canvasIndex={canvasIndex} hidden={hidden} issues={doc.issues} empty={!doc.components.length}/>
  </div>
}

type Written = Address & {body: string; closed: boolean; recovered?: boolean}

export function RecoveredCanvas(props: Written) {
  return <LiveCanvas {...props} recovered/>
}

export function LiveCanvas({body,closed,recovered,canvasIndex=0,...address}: Written) {
  const session = useCanvasSession(canvasIndex)
  const ru = useCanvasLanguage() === 'ru'
  const [reader] = useState(() => new CanvasReader())
  const doc = useMemo(() => reader.read(body,closed), [body,closed,reader])
  const live = !closed && !recovered
  const empty = !doc.components.length || doc.issues.includes('Invalid data')
  return <figure className={'b54 cv' + (live ? ' cv-live-stage' : '')} data-block="canvas" aria-busy={live}>
    {!empty && <Surface doc={doc} session={session}/>}
    {live ? <div className={empty ? 'b54-gh cv-veil' : 'cv-veil-tail'} role="status">
      <div className="cv-veil__head"><AnimalLoader size="inline"/>
        <span>{ru ? 'Рисую холст…' : empty ? 'Building visual canvas…' : 'Composing next block…'}</span></div>
      {!empty && <div className="cv-veil__lines"><i style={{width:'76%'}}/><i style={{width:'48%'}}/></div>}
    </div> : <CanvasNotice {...address} data={() => body} canvasIndex={canvasIndex} issues={doc.issues} empty={empty} incomplete={!closed}/>}
  </figure>
}
