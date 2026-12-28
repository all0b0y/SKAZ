import { createContext, useContext, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import type { BbChatMessage } from '../../types'
import { canvasTurnId } from '../../../../frontend/src/api/bbCanvas'
import { CanvasPreferences, removePreferences } from './preferences'

type Scope = {
  chatId: string
  turnId: string
  profile?: string
  version?: string
  language?: 'ru' | 'en'
}
const Turn = createContext<Scope | null>(null)
export function CanvasTurn({ children, chatId, turnId, profile, version, language }: Scope & {children: ReactNode}) {
  const scope = useMemo(() => ({chatId,turnId,profile,version,language}), [chatId,turnId,profile,version,language])
  return <Turn.Provider value={scope}>{children}</Turn.Provider>
}

/** A visual turn may contain several distinct native assistant messages. */
export function CanvasMessage({ children, turnId }: {children: ReactNode; turnId:string}) {
  const scope = useContext(Turn)
  const value = useMemo(() => scope && turnId && turnId !== scope.turnId ? {...scope,turnId} : scope, [scope,turnId])
  return <Turn.Provider value={value}>{children}</Turn.Provider>
}

export function useCanvasLanguage(fallback: 'ru' | 'en' = 'en') {
  return useContext(Turn)?.language ?? fallback
}
export function useCanvasTurnId() {
  return useContext(Turn)?.turnId
}

/** One renderer belongs to one profile. Keep only user choices, never the model's data or a DOM tree
 * after unmount. A retry/fork has its own turn id. A version disambiguates in-place revisions. */
type Change = { signature: string; value: unknown }
export type Session = {
  edits: Map<string, Change>
  views: Map<string, Array<number>>
  address?: {chatId:string; turnId:string; index:number; profile?:string; version?:string}
  preferences?: CanvasPreferences
  snapshot?: () => string
  lastText?: string
  adjusted?: boolean
  focus?: { id: string; index: number }
  scroll?: Array<number>
}
function createSession(): Session {
  return { edits: new Map(), views: new Map() }
}
const sessions = new Map<string, Session>()

export function forgetCanvas(chatId:string) {
  for(const [key,session] of sessions) {
    if(session.address?.chatId !== chatId) {continue}
    session.preferences=undefined
    sessions.delete(key)
  }
  removePreferences(chatId)
}

export function canvasIdentity(scope: Scope, index: number) {
  return JSON.stringify([scope.profile ?? '',scope.chatId,scope.turnId,scope.version ?? '',index])
}

export function useCanvasSession(index?: number): Session {
  const scope = useContext(Turn)
  const {chatId,turnId,version,profile} = scope ?? {}
  return useMemo(() => {
    if (!chatId || !turnId || index === undefined) {return createSession()}
    const address = {chatId,turnId,profile,version,index}
    const key = canvasIdentity(address,index)
    const saved = sessions.get(key) ?? createSession()
    saved.address = address
    saved.preferences ??= new CanvasPreferences(chatId,key)
    sessions.delete(key)
    sessions.set(key,saved)
    if (sessions.size > 128) {
      for (const [old,session] of sessions) {
        if (!session.snapshot && key !== old) {sessions.delete(old); break}
      }
    }
    return saved
  }, [chatId,turnId,profile,version,index])
}

export function visibleCanvasText(chatId: string, message: Pick<BbChatMessage,'id'|'bbNativeId'|'bbAssistant'>, index: number, fallback: string): string {
  const turnId = canvasTurnId(message)
  const session = sessions.get(canvasIdentity({chatId,turnId},index))
  return session?.snapshot?.() || session?.lastText || fallback
}

export function exportedCanvasText(chatId: string) {
  const items: Array<{turnId:string; index:number; text:string}> = []
  for (const session of sessions.values()) {
    if (!session.address || session.address.chatId !== chatId) {continue}
    const {profile,turnId,version,index} = session.address
    if (profile || version || (!session.views.size && !session.edits.size && !session.adjusted)) {continue}
    const text = session.snapshot?.() || session.lastText
    if (text) {items.push({turnId,index,text})}
  }
  return items
}

type Local = {
  session: Session
  edit: (id: string, value: unknown, path?: string) => void
}
export const LocalCanvas = createContext<Local | null>(null)

/** Tabs, sorting and series selection are UI preferences, never part of the data model. */
type View = number | boolean | ReadonlySet<number> | {index:number;ascending:boolean} | undefined
export function useCanvasView<T extends View>(key: string, fallback: T,
  decode: (positions:Array<number>)=>T, encode:(value:T)=>Array<number>) {
  const session = useContext(LocalCanvas)?.session
  const [value,setValue] = useState(() => {
    const positions = session?.views.get(key) ?? session?.preferences?.read(key)
    if (!positions?.length || !positions.every(v=>Number.isInteger(v) && v>=0 && v<8)) {return fallback}
    session?.views.set(key,positions)
    return decode(positions)
  })
  function update(next: T | ((old: T) => T)) {
    const result = typeof next === 'function' ? next(value) : next
    const positions = encode(result)
    session?.views.set(key,positions)
    session?.preferences?.write(key,positions)
    setValue(result)
  }
  return [value, update] as const
}
