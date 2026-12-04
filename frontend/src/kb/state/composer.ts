import { createStore } from 'zustand/vanilla';
import type { StoreApi } from 'zustand/vanilla';
import type { KbOpenContext, KbQuote, KbRef } from '../../api/kb/types.gen';
import type { Selection } from '../chat/select/model';
import { createAttachmentDraftStore } from '../composer/attachmentDrafts041/draft';
import type { AttachmentDraftStore } from '../composer/attachmentDrafts041/draft';

/**
 * Hand-off into the message field from anywhere in the window: the selection toolbar ("Ask",
 * "Add to question"), "Ask agent about this" in a decision. The composer takes every queued item
 * (`take`) and turns it into tokens/text at the caret. Nothing handed over is ever sent by itself:
 * the user sees it in the field and sends it (⌘K asks in a new chat on its own, see CommandK).
 */
export type ComposerItem =
  | { kind: 'quote'; quote: KbQuote }
  | { kind: 'mention'; ref: KbRef }
  | { kind: 'text'; text: string }
  /** P3-c: «Ask the agent» on a test question — the «📍 question N» chip of the P2 selection. */
  | { kind: 'selection'; selection: Selection };

/** Detached editor nodes preserve mentions, links and quotes while a follow-up waits in this window. */
export interface Followup {
  id: string;
  text: string;
  kind: 'Next' | 'Clarify';
  content: HTMLDivElement;
  context: KbOpenContext;
  selection: Selection | null;
}

interface PendingStop {
  message: string;
  clarification: boolean;
}

export interface ComposerBusState {
  followups: ReadonlyMap<string, ReadonlyArray<Followup>>;
  updateFollowups: (chat: string, change: (rows: ReadonlyArray<Followup>) => ReadonlyArray<Followup>) => void;
  stopping: ReadonlyMap<string, PendingStop>;
  setStopping: (chat: string, stop: PendingStop | null) => void;
  queue: Array<ComposerItem>;
  /** Bumped when the composer should take focus. */
  focusTick: number;
  push: (items: Array<ComposerItem>, options?: { focus?: boolean }) => void;
  take: () => Array<ComposerItem>;
  /** Unsent drafts by chat (`new` = New chat): a draft is never lost or mixed into another question. */
  drafts: Map<string, Array<Node>>;
  attachmentDrafts: AttachmentDraftStore;
}

export type ComposerBus = StoreApi<ComposerBusState>;

export function createComposerBus(): ComposerBus {
  return createStore<ComposerBusState>()((set, get) => ({
    queue: [],
    focusTick: 0,
    followups: new Map(),
    updateFollowups: (chat, change) => set(state => {
      const followups = new Map(state.followups);
      const rows = change(followups.get(chat) ?? []);
      if (rows.length) { followups.set(chat, rows); }
      else { followups.delete(chat); }
      return { followups };
    }),
    stopping: new Map(),
    setStopping: (chat, stop) => set(state => {
      const stopping = new Map(state.stopping);
      if (stop) { stopping.set(chat, stop); }
      else { stopping.delete(chat); }
      return { stopping };
    }),
    drafts: new Map(),
    attachmentDrafts: createAttachmentDraftStore(),
    push: (items, options = {}) => set((s) => ({
      queue: [...s.queue, ...items],
      focusTick: options.focus === false ? s.focusTick : s.focusTick + 1,
    })),
    take: () => {
      const { queue } = get();
      set({ queue: [] });
      return queue;
    },
  }));
}
