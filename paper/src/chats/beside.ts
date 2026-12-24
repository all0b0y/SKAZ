import { createContext, useContext } from 'react'
import type { ReactNode } from 'react'
import { go } from '../core'
import type { KbOpenContext, KbSelection } from '../types'
import type { ChatCommand } from '../composer/commands'

/** What the user has open beside the chat. It goes with every message until it is taken off. */
export interface About {
  key: string; label: string; note: string; placeholder: string; studyId: string
  /** The one open question. Without it the agent gets the whole test. */
  selection?: KbSelection
}
/** Something that happened in the conversation besides messages, such as a search. It stands among the turns by its time. */
export interface Card { key: string; at: number; node: ReactNode }
/** Looking for papers is SKAZ's own work, so it starts from a button and a command and not from a message. */
export interface Find {
  /** What to look for when the field is empty. */
  usual?: string
  busy: boolean
  start: (query: string) => Promise<boolean>
}
export type Doing = 'idle' | 'think' | 'ask' | 'pack'
/** A chat shown in a place of its own instead of the Chats section: beside a test, or in Explore. */
export interface Beside {
  about?: About
  /** Words to put in the message field once. */
  prompt?: string
  /** The user opened or used the chat, so its field may take the focus from the test. */
  focus: boolean
  used: () => void
  open: (chatId?: string) => void
  placeholder?: string
  /** What is open beside the chat and has no mark in the field. */
  context?: KbOpenContext
  cards?: ReadonlyArray<Card>
  /** Stands on the upper edge of the field and shows what the agent is doing. */
  perch?: (doing: Doing) => ReactNode
  /** The page before the first message. It gets the message field to place. */
  empty?: (composer: ReactNode) => ReactNode
  find?: Find
  /** Opens the dossier of the topic on screen. */
  dossier?: () => void
  /** Commands that make no sense here. */
  without?: ReadonlyArray<ChatCommand>
  /** Names of papers in an answer open them. */
  papers?: PaperLinks
}
export interface PaperLinks { names: ReadonlyArray<{ id: string; name: string; title: string }>; open: (id: string) => void }
export const BesideContext = createContext<Beside | undefined>(undefined)
export const useBeside = () => useContext(BesideContext)

const inChats = (chatId?: string) => go('chats', chatId ? { c:chatId } : {})
/** Shows another chat in the place where this one is: the Chats section or the panel beside a test. */
export function useOpenChat() {return useBeside()?.open ?? inChats}
/** The key of the draft for a chat that does not exist yet. */
export function useNewDraftKey() {return useBeside() ? 'beside' : 'new'}
/** Asks in the conversation on screen, as if the user had typed it. */
export function askHere(text: string) {window.dispatchEvent(new CustomEvent('paper:ask', { detail: { text } }))}
