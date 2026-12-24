import { createContext, useContext } from 'react'
import { go } from '../core'
import type { KbSelection } from '../types'

/** What the user has open beside the chat. It goes with every message until it is taken off. */
export interface About {
  key: string; label: string; note: string; placeholder: string; studyId: string
  /** The one open question. Without it the agent gets the whole test. */
  selection?: KbSelection
}
/** A chat shown beside other work, such as a test, instead of filling the Chats section. */
export interface Beside {
  about: About
  /** Words to put in the message field once. */
  prompt?: string
  /** The user opened or used the chat, so its field may take the focus from the test. */
  focus: boolean
  used: () => void
  open: (chatId?: string) => void
}
export const BesideContext = createContext<Beside | undefined>(undefined)
export const useBeside = () => useContext(BesideContext)

const inChats = (chatId?: string) => go('chats', chatId ? { c:chatId } : {})
/** Shows another chat in the place where this one is: the Chats section or the panel beside a test. */
export function useOpenChat() {return useBeside()?.open ?? inChats}
/** The key of the draft for a chat that does not exist yet. */
export function useNewDraftKey() {return useBeside() ? 'beside' : 'new'}
