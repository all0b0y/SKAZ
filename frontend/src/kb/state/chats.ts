import { createStore } from 'zustand/vanilla';
import type { StoreApi } from 'zustand/vanilla';
import type { KbChat, KbChatEvent, KbChatSummary, KbMessage, KbMessageInput, KbOpenContext, KbSavedAnalysis, KbVisualPreflightResponse } from '../../api/kb/types.gen';
import type { EngineId } from '../api/names';
import type { KbChatSearchRules } from '../api/searchRules';
import { errorText, KbApiError } from '../api/client';
import type { KbClient } from '../api/client';
import { hermesPolicyRefusal, HERMES_POLICY_UNAVAILABLE_TEXT } from '../api/hermesPolicy';
import type { ActionResult, Load } from './library';
import { longPoll } from './poll';
import { NEW_CHAT_KEY } from '../chat/sideOrder';
import { adjacentSelection } from '../shell/chatTabs041';
import type { CloseResult, ReadingAnchor } from '../shell/chatTabs041';
import { answerQuestion, decidePermission, isWaitingPart, partsOf, undoPermission } from '../api/permissions';
import type { AnyMessagePart, KbChatSummaryP, KbPermissionDecision, KbPermissionPart, KbQuestionAnswer, KbQuestionPart } from '../api/permissions';

export interface OpenChat {
  chat: KbChat | null;
  load: Load;
  error: string | null;
  /** List activity observed while detail was unfollowed, until its event feed catches up. */
  backgroundActivity?: Pick<KbChatSummary, 'state' | 'waiting_for_user'>;
  /** IDs that were pending in cached detail when an inactive summary reported no wait. */
  stalePermissionIds?: ReadonlySet<string>;
}

export interface AgentChoice {
  engine: EngineId;
  model: string | null;
  effort: string | null;
}

type SendResult = { ok: true; value: string } | {
  ok: false; error: string; visualRefusal?: KbVisualPreflightResponse; policyRefused?: true;
};

export interface ChatsData {
  list: Array<KbChatSummary>;
  listTotal: number;
  listLoad: Load;
  listError: string | null;
  listCursor: number;
  /** Chat in the centre; null = a new, not yet created chat (or all tabs closed). */
  currentId: string | null;
  /** Ordered open chat tab IDs (unique). */
  openTabIds: Array<string>;
  /** Most recently closed tab chat ID available for reopening. */
  lastClosedTabId: string | null;
  /** LIFO stack of closed tab chat IDs (oldest -> newest). */
  closedTabHistory: Array<string>;
  /** True after closing the last open tab until a tab is opened/reopened or New chat starts. */
  allTabsClosed: boolean;
  /** Per-chat reading anchors keyed by chat ID; preserved across tab close/reopen. */
  readingAnchors: Record<string, ReadingAnchor>;
  chats: Record<string, OpenChat>;
  /** Agent/model/effort picked for the new chat before its first message. */
  draftAgent: AgentChoice | null;
  /** Search and source choices for New chat, kept in memory until its first send. */
  draftSearchRules: KbChatSearchRules | null;
  /** How the user answered a permission request in this window (to say «Allowed in this chat»). */
  decisions: Record<string, KbPermissionDecision['decision']>;
  /** Shared by the chat card and review panel while one decision is being sent. */
  permissionDecisionsInFlight: Partial<Record<string, KbPermissionDecision['decision']>>;
}

export interface ChatsActions {
  loadList: () => Promise<void>;
  /** Keep the list live (answering / new answer indicators). Returns stop. */
  startListPoll: () => () => void;
  open: (id: string | null) => void;
  selectTab: (chatId: string) => boolean;
  closeTab: (chatId: string) => CloseResult;
  closeTabs: (ids: ReadonlyArray<string>, contextId: string) => CloseResult;
  reopenLastTab: () => string | null;
  setReadingAnchor: (chatId: string, anchor: ReadingAnchor) => void;
  getReadingAnchor: (chatId: string) => ReadingAnchor | undefined;
  clearReadingAnchor: (chatId: string) => void;
  registerBeforeSwitch: (listener: ((outgoingId: string | null) => void) | null) => () => void;
  load: (id: string) => Promise<void>;
  /** Follow one chat's events (streamed text, states, title). Returns stop. */
  follow: (id: string) => () => void;
  /** Create the chat if needed, then send. A Hermes receipt alone does not commit the draft. */
  send: (input: KbMessageInput, context: KbOpenContext, options?: {
    newChat?: boolean;
    /** The caller opens the new chat only when its draft is no longer needed (Search). */
    deferOpen?: boolean;
    draftChatId?: string | null;
    onDraftChatCreated?: (chatId: string) => void;
    /** SKAZ recorded this turn; its outcome is not known yet. The next draft can be edited. */
    onAwaitingOutcome?: () => void;
    initialAgent?: AgentChoice | null;
    expectedTarget?: AgentChoice;
  }) => Promise<SendResult>;
  stop: (chatId: string, messageId: string, intent?: 'answer' | 'shaping') => Promise<ActionResult>;
  regenerate: (chatId: string, messageId: string) => Promise<ActionResult>;
  /** Your question changed in place: the messages after it go and it is answered again (409 while answering). */
  edit: (chatId: string, messageId: string, input: KbMessageInput) => Promise<ActionResult>;
  resume: (chatId: string, messageId: string) => Promise<ActionResult>;
  /** The page written; `warning` names what was left out (a diagram without material quotes). */
  saveMessage: (chatId: string, messageId: string) => Promise<ActionResult<KbSavedAnalysis>>;
  saveChat: (chatId: string) => Promise<ActionResult<KbSavedAnalysis>>;
  exportChat: (chatId: string) => Promise<ActionResult<{ file_name: string; markdown: string }>>;
  rename: (chatId: string, title: string) => Promise<ActionResult>;
  setPinned: (chatId: string, pinned: boolean) => Promise<ActionResult>;
  remove: (chatId: string, keepExperience?: boolean) => Promise<ActionResult>;
  markRead: (chatId: string) => Promise<void>;
  /** Change agent/model/effort; on an existing chat the backend records it (409 = not available). */
  setAgent: (chatId: string | null, choice: AgentChoice) => Promise<ActionResult>;
  setDraftAgent: (choice: AgentChoice | null) => void;
  setDraftSearchRules: (rules: KbChatSearchRules | null) => void;
  /** A material or page was deleted: mark it gone in every loaded chat (see `forgetInChat`). */
  forget: (gone: Gone) => void;
  /** Answer an agent's permission request (0.3.1 P); the card shows the returned part. */
  decide: (chatId: string, partId: string, body: KbPermissionDecision) => Promise<ActionResult<KbPermissionPart>>;
  /** Undo a change allowed without a question; 409 = the page changed since (reason in words). */
  undo: (chatId: string, partId: string) => Promise<ActionResult<KbPermissionPart>>;
  /** Answer an agent's question by option or own text (also a late pick after writing instead). */
  answer: (chatId: string, partId: string, body: KbQuestionAnswer) => Promise<ActionResult<KbQuestionPart>>;
  /** A part as the backend answered it (a study block after a grade, 0.3.1 S): replaced in place. */
  applyPart: (chatId: string, part: AnyMessagePart) => void;
}

export type ChatsStore = StoreApi<ChatsData & ChatsActions>;

async function act<T>(fn: () => Promise<T>): Promise<ActionResult<T>> {
  try {
    return { ok: true, value: await fn() };
  } catch (error) {
    return { ok: false, error: errorText(error) };
  }
}

const byUpdated = (a: KbChatSummary, b: KbChatSummary) => b.updated_at.localeCompare(a.updated_at);

const RECENT_CHATS = 50;
const PINNED_PREVIEW = 8;
function sidebarSummaries(rows: Array<KbChatSummary>): Array<KbChatSummary> {
  const sorted = [...new Map(rows.map((c) => [c.id, c])).values()].sort(byUpdated);
  let pinned = 0, recent = 0;
  return sorted.filter((c) => c.pinned ? ++pinned <= PINNED_PREVIEW : ++recent <= RECENT_CHATS);
}

function summaryOf(chat: KbChat): KbChatSummary {
  const { messages: _m, cursor: _c, ...rest } = chat;
  void _m; void _c;
  return rest;
}

export function latestStreamingAnswer(chat: Pick<KbChat, 'messages'> | null) {
  if (!chat) { return null; }
  for (let i = chat.messages.length - 1; i >= 0; i--) {
    const message = chat.messages[i];
    if (message?.role === 'assistant' && message.state === 'streaming') { return message; }
  }
  return null;
}

/** True while an answer in this chat is still being written. */
export function isAnswering(chat: Pick<KbChat, 'messages'> | null): boolean {
  return latestStreamingAnswer(chat) !== null;
}

/**
 * Bug 7 (2026-10-26): a question shows the moment it is sent — your message and an answer that is
 * starting, under local ids — and gives way to the backend's copies when they come.
 */
export const LOCAL_ID = 'local-';
export const isLocal = (id: string) => id.startsWith(LOCAL_ID);
function withoutLocal(messages: Array<KbMessage>): Array<KbMessage> {
  return messages.some((m) => isLocal(m.id)) ? messages.filter((m) => !isLocal(m.id)) : messages;
}
let localSeq = 0;
function localPair(chat: KbChat, input: KbMessageInput): [KbMessage, KbMessage] {
  const seq = chat.messages.reduce((top, m) => Math.max(top, m.seq), 0);
  const now = new Date().toISOString();
  localSeq += 1;
  const base = { created_at: now, engine: chat.engine, model: chat.model, failure: null, saved_page_id: null };
  return [
    { ...base, id: `${LOCAL_ID}u${localSeq}`, seq: seq + 1, role: 'user', state: 'done',
      parts: input.text ? [{ type: 'text', text: input.text }] : [], input },
    { ...base, id: `${LOCAL_ID}a${localSeq}`, seq: seq + 2, role: 'assistant', state: 'streaming', parts: [], input: null },
  ];
}

function upsertMessage(messages: Array<KbMessage>, message: KbMessage): Array<KbMessage> {
  const i = messages.findIndex((m) => m.id === message.id);
  if (i < 0) { return [...messages, message].sort((a, b) => a.seq - b.seq); }
  const next = messages.slice();
  next[i] = message;
  return next;
}

/** What is gone from the library: chips to it in already loaded answers stop pointing at it. */
export interface Gone {
  material?: string;
  page?: string;
}

/**
 * A deleted material or page, in the answers of a chat already on screen (QA D4/B9/D5): its
 * citations become "no longer available" and its page chips "removed", exactly as a fresh read
 * from the backend would show them — no reload needed. Untouched messages keep their identity.
 */
export function forgetInChat(chat: KbChat, gone: Gone): KbChat {
  const cite = <T extends { material_id: string; available: boolean }>(c: T): T =>
    (gone.material && c.material_id === gone.material && c.available ? { ...c, available: false } : c);
  let changed = false;
  const messages = chat.messages.map((m) => {
    const parts = m.parts.map((part) => {
      let next = part;
      if (part.type === 'cite') {
        const citation = cite(part.citation);
        if (citation !== part.citation) { next = { ...part, citation }; }
      } else if (part.type === 'connection') {
        const folders = part.folders.map((f) => { const citation = cite(f.citation); return citation === f.citation ? f : { ...f, citation }; });
        const page = gone.page && part.page?.id === gone.page ? null : part.page;
        if (page !== part.page || folders.some((f, i) => f !== part.folders[i])) { next = { ...part, folders, page }; }
      } else if (part.type === 'page' && gone.page && part.page.id === gone.page && part.available !== false) {
        next = { ...part, available: false };
      }
      if (next !== part) { changed = true; }
      return next;
    });
    return parts.some((p, i) => p !== m.parts[i]) ? { ...m, parts } : m;
  });
  return changed ? { ...chat, messages } : chat;
}

/** Replace a part by its identity; tool call ids are local to one explicitly addressed answer. */
export function replacePart(messages: Array<KbMessage>, part: AnyMessagePart, messageId?: string | null): Array<KbMessage> | null {
  const tool = part.type === 'tool';
  const id = tool ? part.call_id : 'id' in part ? part.id : null;
  if (!id || (tool && !messageId)) { return null; }
  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i];
    if (!m) { continue; }
    if (messageId && m.id !== messageId) { continue; }
    const at = partsOf(m).findIndex((p) => tool ? p.type === 'tool' && p.call_id === id
      : p.type === part.type && 'id' in p && p.id === id);
    if (at < 0) { continue; }
    const parts = m.parts.slice();
    parts[at] = part;
    const next = messages.slice();
    next[i] = { ...m, parts };
    return next;
  }
  return null;
}

function pendingPermissionIds(chat: KbChat | null | undefined): ReadonlySet<string> | undefined {
  const ids = new Set<string>();
  for (const message of chat?.messages ?? []) {
    for (const part of message.parts) {
      if (part.type === 'permission' && part.status === 'pending') { ids.add(part.id); }
    }
  }
  return ids.size ? ids : undefined;
}

/** A cached pending card can outlive the wait or the local decision that ended it. */
export function permissionNeedsDetail(s: ChatsData, chatId: string, partId: string): boolean {
  return s.chats[chatId]?.stalePermissionIds?.has(partId) === true || s.decisions[partId] !== undefined;
}

const waitingOf = (chat: KbChat, stalePermissionIds?: ReadonlySet<string>): Partial<KbChatSummaryP> =>
  ({ waiting_for_user: chatWaits(chat, stalePermissionIds) });

/** A permission or a question of this chat still waits for the user. */
export function chatWaits(chat: Pick<KbChat, 'messages'>, stalePermissionIds?: ReadonlySet<string>): boolean {
  return chat.messages.some((m) => partsOf(m).some((part) =>
    isWaitingPart(part) && !(part.type === 'permission' && stalePermissionIds?.has(part.id))));
}

function unmatchedActivity(
  chat: KbChat | null, summary: NonNullable<OpenChat['backgroundActivity']>, stalePermissionIds?: ReadonlySet<string>,
) {
  if (chat && isAnswering(chat) === (summary.state === 'answering') && chatWaits(chat, stalePermissionIds) === !!summary.waiting_for_user) {
    return undefined;
  }
  return { state: summary.state, waiting_for_user: summary.waiting_for_user };
}

function detailActivityChanged(before: KbChat, after: KbChat, stalePermissionIds?: ReadonlySet<string>) {
  return latestStreamingAnswer(before)?.id !== latestStreamingAnswer(after)?.id
    || chatWaits(before, stalePermissionIds) !== chatWaits(after, stalePermissionIds);
}

/** A pending send is newer than the background report. Keep the report for rollback if it fails. */
export function backgroundActivity(open: OpenChat | undefined) {
  return open?.backgroundActivity && !open.chat?.messages.some((m) => isLocal(m.id))
    ? open.backgroundActivity : undefined;
}

/**
 * Apply long-poll events to a chat. A `message` event is a full snapshot; `delta` appends text;
 * `part_update` (0.3.1 P) replaces the part with the same id.
 */
export function applyEvents(chat: KbChat, events: Array<KbChatEvent>): KbChat {
  let messages = chat.messages;
  let title = chat.title;
  for (const event of events) {
    const e = event;
    if (e.type === 'part_update') {
      if (e.part) { messages = replacePart(messages, e.part, e.message_id) ?? messages; }
      continue;
    }
    if (e.type === 'removed') {
      messages = messages.filter((m) => m.id !== e.message_id);
      continue;
    }
    if (e.type === 'title') {
      if (e.text) { title = e.text; }
      continue;
    }
    if ((e.type === 'message' || e.type === 'state') && e.message) {
      // The backend's copy of a question just sent replaces the one shown at once (bug 7).
      if (e.message.role === 'user') { messages = withoutLocal(messages); }
      messages = upsertMessage(messages, e.message);
      continue;
    }
    const i = messages.findIndex((m) => m.id === e.message_id);
    if (i < 0) { continue; }
    const m = messages[i];
    if (!m) { continue; }
    let next: KbMessage = m;
    if (e.type === 'delta' && e.text) {
      const parts = m.parts.slice();
      const last = parts.at(-1);
      if (last && last.type === 'text') { parts[parts.length - 1] = { type: 'text', text: last.text + e.text }; }
      else { parts.push({ type: 'text', text: e.text }); }
      next = { ...m, parts };
    } else if (e.type === 'part' && e.part) {
      next = { ...m, parts: [...m.parts, e.part] };
    } else if (e.type === 'state' && e.text) {
      next = { ...m, state: e.text as KbMessage['state'] };
    }
    messages = messages.slice();
    messages[i] = next;
  }
  const cursor = events.reduce((acc, e) => Math.max(acc, e.seq), chat.cursor);
  return { ...chat, title, messages, cursor, state: isAnswering({ messages }) ? 'answering' : 'idle' };
}

export function createChatsStore(client: KbClient): ChatsStore {
  return createStore<ChatsData & ChatsActions>()((set, get, store) => {
    const closedTabOrders = new Map<string, ReadonlyArray<string>>();
    let creatingDraft: { closed: boolean } | null = null;
    let beforeSwitch: ((outgoingId: string | null) => void) | null = null;
    const lastSendReceipt = new Map<string, { userId: string; answerId: string }>();
    const feeds = new Map<string, { readers: number; stop: () => void }>();
    const retainFeed = (id: string, start: () => () => void) => {
      const feed = feeds.get(id) ?? { readers: 0, stop: start() };
      feeds.set(id, feed);
      feed.readers++;
      let released = false;
      return () => {
        if (released) { return; }
        released = true;
        if (--feed.readers === 0) {
          feed.stop();
          feeds.delete(id);
        }
      };
    };
    const awaitHermesOutcome = (id: string, answerId: string) => new Promise<SendResult>((resolve) => {
      // Share the chat's feed with the screen. Leaving a tab must not lose the result of its send.
      const release = get().follow(id);
      const check = (s: ChatsData) => {
        const open = s.chats[id];
        const answer = open?.chat?.messages.find((message) => message.id === answerId);
        // A real agent question/permission can only be raised after the turn has started. Let the
        // user answer it. A snapshot without this ID is not a verdict on the send.
        if (open && (!answer || (answer.state === 'streaming' && !partsOf(answer).some(isWaitingPart)))) { return; }
        unsubscribe();
        release();
        if (!answer) { resolve({ ok: false, error: 'Couldn’t confirm the request. Your draft was kept.' }); return; }
        const refusal = hermesPolicyRefusal(answer);
        resolve(refusal ? { ok: false, error: refusal.message || HERMES_POLICY_UNAVAILABLE_TEXT, policyRefused: true }
          : { ok: true, value: id });
      };
      const unsubscribe = store.subscribe(check);
      check(get());
    });
    const putChat = (chat: KbChat) => {
      set((s) => ({
        chats: { ...s.chats, [chat.id]: { chat, load: 'ready', error: null } },
        list: sidebarSummaries([summaryOf(chat), ...s.list.filter((c) => c.id !== chat.id)]),
        listTotal: s.list.some((c) => c.id === chat.id) ? s.listTotal : s.listTotal + 1,
      }));
    };
    const patchSummary = (id: string, patch: Partial<KbChatSummary>) => {
      set((s) => {
        const open = s.chats[id];
        return {
          list: s.list.map((c) => (c.id === id ? { ...c, ...patch } : c)),
          chats: open?.chat ? { ...s.chats, [id]: { ...open, chat: { ...open.chat, ...patch } } } : s.chats,
        };
      });
    };
    /**
     * Put a request's answer into its chat. `created`: the new answer the request made (send, edit,
     * regenerate, resume) is returned as it was created, and the long poll may already show more of
     * it (C-19): a copy already here is the same or newer, so it stays.
     */
    const merge = (id: string, messages: Array<KbMessage>, created?: KbMessage) => {
      const open = get().chats[id];
      if (!open?.chat) { return; }
      // The backend's copy of a question replaces the one shown at once in the same update (bug 7).
      let next = messages.some((m) => m.role === 'user') ? withoutLocal(open.chat.messages) : open.chat.messages;
      for (const m of messages) { next = upsertMessage(next, m); }
      if (created && !next.some((m) => m.id === created.id)) { next = upsertMessage(next, created); }
      const chat = { ...open.chat, messages: next, state: isAnswering({ messages: next }) ? 'answering' as const : 'idle' as const };
      const activity = created ? undefined : open.backgroundActivity;
      set((s) => ({ chats: { ...s.chats, [id]: { ...open, chat, backgroundActivity: activity } },
        list: s.list.map((c) => (c.id === id ? { ...c, state: activity?.state ?? chat.state } : c)) }));
    };
    /** A part the backend answered with: in place in its chat; the list's waiting mark follows. */
    const putPart = (chatId: string, part: AnyMessagePart) => {
      const open = get().chats[chatId];
      if (!open?.chat) { return; }
      const messages = replacePart(open.chat.messages, part);
      if (!messages) { return; }
      const chat = { ...open.chat, messages };
      const waiting = waitingOf(chat, open.stalePermissionIds);
      set((s) => ({
        chats: { ...s.chats, [chatId]: { ...open, chat } },
        list: s.list.map((c) => (c.id === chatId ? { ...c, ...waiting } : c)),
      }));
    };
    const supersedeQuestions = (chatId: string) => {
      const open = get().chats[chatId];
      for (const m of open?.chat?.messages ?? []) {
        for (const p of partsOf(m)) { if (p.type === 'question' && p.status === 'pending') { putPart(chatId, { ...p, status: 'superseded' }); } }
      }
    };
    return {
      list: [],
      listTotal: 0,
      listLoad: 'idle',
      listError: null,
      listCursor: 0,
      currentId: null,
      openTabIds: [],
      lastClosedTabId: null,
      closedTabHistory: [],
      allTabsClosed: false,
      readingAnchors: {},
      chats: {},
      draftAgent: null,
      draftSearchRules: null,
      decisions: {},
      permissionDecisionsInFlight: {},

      loadList: async () => {
        set({ listLoad: get().listLoad === 'ready' ? 'ready' : 'loading', listError: null });
        try {
          const [recent, pinned, total] = await Promise.all([
            client.call('GET /kb/chats', { query: { limit: RECENT_CHATS } }),
            client.call('GET /kb/chats', { query: { limit: PINNED_PREVIEW, filter: 'pinned' } }),
            client.call('GET /kb/chats/count'),
          ]);
          set({ list: sidebarSummaries([...recent, ...pinned]), listTotal: total, listLoad: 'ready' });
        } catch (error) {
          set({ listLoad: 'error', listError: errorText(error) });
        }
      },

      startListPoll: () => longPoll(async (cursor, wait, signal) => {
        const res = await client.call('GET /kb/chats/events', { query: { after: cursor, wait, limit: RECENT_CHATS } });
        if (signal.aborted) { return { cursor, changed: false }; }
        if (res.chats.length) {
          set((s) => {
            const byId = new Map(s.list.map((c) => [c.id, c]));
            const chats = { ...s.chats };
            for (const c of res.chats) {
              const open = chats[c.id];
              const hasLocal = !!open?.chat?.messages.some((m) => isLocal(m.id));
              if (hasLocal && c.state === 'idle') {
                const prev = byId.get(c.id);
                byId.set(c.id, { ...c, state: prev?.state ?? 'answering' });
              } else {
                byId.set(c.id, c);
              }
              if (open) {
                const useSummary = c.id !== s.currentId && !hasLocal;
                // The summary can supersede the wait for cached IDs without deciding what happened to them.
                const stalePermissionIds = useSummary && c.waiting_for_user === false
                  ? pendingPermissionIds(open.chat) : open.stalePermissionIds;
                chats[c.id] = {
                  ...open,
                  stalePermissionIds,
                  backgroundActivity: useSummary ? unmatchedActivity(open.chat, c, stalePermissionIds) : open.backgroundActivity,
                  chat: open.chat && {
                    ...open.chat,
                    title: c.title,
                    pinned: c.pinned,
                    unread: c.unread,
                    ...(useSummary && { state: c.state, waiting_for_user: (c).waiting_for_user }),
                  },
                };
              }
            }
            return { list: sidebarSummaries([...byId.values()]), chats };
          });
        }
        if (res.cursor !== cursor && cursor !== 0) {
          const total = await client.call('GET /kb/chats/count');
          if (!signal.aborted) { set({ listTotal: total }); }
        }
        set({ listCursor: res.cursor });
        return { cursor: res.cursor, changed: res.chats.length > 0 };
      }, get().listCursor),

      open: (id) => {
        const prevId = get().currentId;
        if (prevId && prevId !== id) { beforeSwitch?.(prevId); }
        if (!id) {
          set((s) => {
            const ids = [...s.openTabIds];
            if (!ids.includes(NEW_CHAT_KEY)) { ids.splice(prevId ? ids.indexOf(prevId) + 1 : ids.length, 0, NEW_CHAT_KEY); }
            if (creatingDraft?.closed) { return { currentId: null, openTabIds: ids, allTabsClosed: false }; }
            const history = s.closedTabHistory.filter(closed => closed !== NEW_CHAT_KEY);
            closedTabOrders.delete(NEW_CHAT_KEY);
            return { currentId: null, openTabIds: ids, allTabsClosed: false,
              closedTabHistory: history, lastClosedTabId: history.at(-1) ?? null };
          });
          return;
        }
        set((s) => {
          const nextOpenIds = [...s.openTabIds];
          if (!nextOpenIds.includes(id)) {
            const after = prevId ?? NEW_CHAT_KEY;
            const index = nextOpenIds.indexOf(after);
            nextOpenIds.splice(index < 0 ? nextOpenIds.length : index + 1, 0, id);
          }
          closedTabOrders.delete(id);
          const nextHistory = s.closedTabHistory.filter((x) => x !== id);
          return {
            currentId: id,
            openTabIds: nextOpenIds,
            closedTabHistory: nextHistory,
            lastClosedTabId: nextHistory.at(-1) ?? null,
            allTabsClosed: false,
          };
        });
        if (!get().chats[id]) { void get().load(id); }
      },

      selectTab: (chatId) => {
        const s = get();
        if (!s.openTabIds.includes(chatId)) { return false; }
        if (chatId === NEW_CHAT_KEY) { get().open(null); return true; }
        if (s.currentId && s.currentId !== chatId) { beforeSwitch?.(s.currentId); }
        if (s.currentId !== chatId || s.allTabsClosed) {
          set({ currentId: chatId, allTabsClosed: false });
        }
        if (!get().chats[chatId]) { void get().load(chatId); }
        return true;
      },

      closeTab: (chatId) => get().closeTabs([chatId], chatId),

      closeTabs: (ids, contextId) => {
        const s = get();
        const removed = new Set(ids);
        const closing = s.openTabIds.filter(id => removed.has(id));
        if (!closing.length) { return { closed: false, wasActive: false, nextActiveId: s.currentId, focusId: null }; }
        const current = s.currentId ?? NEW_CHAT_KEY;
        const remaining = s.openTabIds.filter(id => !removed.has(id));
        const first = s.openTabIds.indexOf(contextId);
        const adjacent = s.openTabIds.slice(first + 1).find(id => !removed.has(id))
          ?? remaining.at(-1) ?? null;
        const wasActive = removed.has(current);
        const next = wasActive ? remaining.includes(contextId) ? contextId : adjacent : current;
        if (wasActive && s.currentId) { beforeSwitch?.(s.currentId); }
        const nextActiveId = next === NEW_CHAT_KEY ? null : next;
        if (creatingDraft && closing.includes(NEW_CHAT_KEY)) { creatingDraft.closed = true; }
        // A draft awaiting its real ID can be restored even after a fresh empty tab replaces it.
        const saved = remaining.length || creatingDraft ? closing : closing.filter(id => id !== NEW_CHAT_KEY);
        for (const id of saved) { closedTabOrders.set(id, s.openTabIds); }
        const history = [...s.closedTabHistory.filter(id => !removed.has(id)), ...saved].slice(-20);
        for (const id of closedTabOrders.keys()) { if (!history.includes(id)) { closedTabOrders.delete(id); } }
        set({ currentId: nextActiveId, openTabIds: remaining.length ? remaining : [NEW_CHAT_KEY], allTabsClosed: false,
          closedTabHistory: history, lastClosedTabId: history.at(-1) ?? null });
        if (nextActiveId && !get().chats[nextActiveId]) { void get().load(nextActiveId); }
        return { closed: true, wasActive, nextActiveId, focusId: remaining.includes(contextId) ? contextId : adjacent };
      },

      reopenLastTab: () => {
        const s = get();
        const id = s.lastClosedTabId;
        if (!id) { return null; }
        const order = closedTabOrders.get(id) ?? [];
        const previousIndex = order.indexOf(id);
        const ids = s.openTabIds.filter(open => open !== id);
        // A numeric slot alone shifts as a batch is restored in reverse. Use surviving neighbours.
        const right = order.slice(previousIndex + 1).find(peer => ids.includes(peer));
        const left = order.slice(0, previousIndex).reverse().find(peer => ids.includes(peer));
        const position = right ? ids.indexOf(right) : left ? ids.indexOf(left) + 1 : Math.max(0, previousIndex);
        if (id === NEW_CHAT_KEY && creatingDraft) { creatingDraft.closed = false; }
        ids.splice(position, 0, id);
        if (s.currentId) { beforeSwitch?.(s.currentId); }
        const history = s.closedTabHistory.filter(closed => closed !== id);
        closedTabOrders.delete(id);
        const currentId = id === NEW_CHAT_KEY ? null : id;
        set({ currentId, openTabIds: ids, closedTabHistory: history, lastClosedTabId: history.at(-1) ?? null, allTabsClosed: false });
        if (currentId && !get().chats[currentId]) { void get().load(currentId); }
        return id;
      },

      setReadingAnchor: (chatId, anchor) => {
        if (!chatId) { return; }
        set((s) => ({
          readingAnchors: { ...s.readingAnchors, [chatId]: anchor },
        }));
      },

      getReadingAnchor: (chatId) => get().readingAnchors[chatId],

      clearReadingAnchor: (chatId) => {
        set((s) => {
          if (!(chatId in s.readingAnchors)) { return s; }
          const next = { ...s.readingAnchors };
          delete next[chatId];
          return { readingAnchors: next };
        });
      },

      registerBeforeSwitch: (listener) => {
        beforeSwitch = listener;
        return () => {
          if (beforeSwitch === listener) { beforeSwitch = null; }
        };
      },

      load: async (id) => {
        const receiptAtStart = lastSendReceipt.get(id);
        const cursorAtStart = get().chats[id]?.chat?.cursor;
        set((s) => ({ chats: { ...s.chats, [id]: { ...s.chats[id], chat: s.chats[id]?.chat ?? null, load: 'loading', error: null } } }));
        try {
          const chat = await client.call('GET /kb/chats/{chat_id}', { path: { chat_id: id } });
          set((s) => {
            const open = s.chats[id];
            if (!open) { return s; } // The chat was explicitly removed while reading it.
            const receipt = lastSendReceipt.get(id);
            const current = open.chat;
            const missedReceipt = receipt && receipt !== receiptAtStart &&
              (!chat.messages.some((m) => m.id === receipt.userId) || !chat.messages.some((m) => m.id === receipt.answerId));
            // A GET can predate a persisted POST pair or overlap a newer detail response. A lower
            // cursor is still allowed for an in-order read after a backend restart.
            if (current && (missedReceipt || (current.cursor !== cursorAtStart && chat.cursor < current.cursor))) {
              return { chats: { ...s.chats, [id]: { ...open, load: 'ready', error: null } } };
            }
            const { backgroundActivity: activity, stalePermissionIds } = open;
            return { chats: { ...s.chats, [id]: { chat, load: 'ready', error: null,
              stalePermissionIds, backgroundActivity: activity && unmatchedActivity(chat, activity, stalePermissionIds) } } };
          });
        } catch (error) {
          set((s) => {
            const open = s.chats[id];
            if (!open) { return s; }
            const overtaken = open.chat && (lastSendReceipt.get(id) !== receiptAtStart || open.chat.cursor !== cursorAtStart);
            return { chats: { ...s.chats, [id]: { ...open, load: overtaken ? 'ready' : 'error', error: overtaken ? null : errorText(error) } } };
          });
        }
      },

      follow: (id) => retainFeed(id, () => longPoll(async (_cursor, wait, signal) => {
        const open = get().chats[id];
        if (!open?.chat) { return { cursor: 0, changed: false }; }
        const after = open.chat.cursor;
        const res = await client.call('GET /kb/chats/{chat_id}/events', { path: { chat_id: id }, query: { after, wait } });
        if (signal.aborted) { return { cursor: after, changed: false }; }
        const now = get().chats[id];
        if (!now?.chat) { return { cursor: res.cursor, changed: false }; }
        const current = now.chat;
        if (res.cursor < after && current.cursor === after) {
          // A process restart can rebase the feed. Read the canonical snapshot rather than
          // discarding a refusal as an old event, or interpreting cursor movement as acceptance.
          await get().load(id);
          return { cursor: res.cursor, changed: true };
        }
        const fresh = res.events.filter((e) => e.seq > current.cursor);
        if (fresh.length) {
          const chat = applyEvents(now.chat, fresh);
          // A replay of the same streaming answer can update its text without advancing activity.
          // Only a matching state or an actual transition on the resumed feed releases the summary.
          const prior = now.backgroundActivity;
          const resumed = get().currentId === id && prior === open.backgroundActivity;
          const stalePermissionIds = now.stalePermissionIds;
          const activity = prior && !(resumed && detailActivityChanged(now.chat, chat, stalePermissionIds))
            ? unmatchedActivity(chat, prior, stalePermissionIds) : undefined;
          set((s) => ({
            chats: { ...s.chats, [id]: { ...now, chat, backgroundActivity: activity } },
            list: s.currentId !== id ? s.list : s.list.map((c) => (c.id === id
              ? { ...c, title: chat.title, state: chat.state, ...waitingOf(chat, stalePermissionIds), ...activity } : c)),
          }));
        }
        return { cursor: res.cursor, changed: fresh.length > 0 };
      }, 0)),

      send: async (input, context, options = {}) => {
        let id = options.draftChatId !== undefined ? options.draftChatId : options.newChat ? null : get().currentId;
        if (!id) {
          const draft = options.expectedTarget ?? (options.newChat
            ? options.initialAgent ?? get().draftAgent : get().draftAgent ?? options.initialAgent);
          const rules = options.newChat ? null : get().draftSearchRules;
          const scoped = options.draftChatId === null;
          const pending = scoped && !options.newChat ? { closed: false } : null;
          if (pending) {
            creatingDraft = pending;
            if (!get().openTabIds.length && !get().currentId) { get().open(null); }
          }
          try {
            const chat = await client.call('POST /kb/chats', {
              body: { ...(draft && { engine: draft.engine, model: draft.model, effort: draft.effort }),
                ...(rules && { search_rules: { web: rules.web, sources_only: rules.sources_only,
                  sources: rules.sources.map((s) => s.id), excluded: rules.excluded.map((s) => s.id), as_global: false } }) },
            });
            putChat(chat);
            id = chat.id;
            const prevId = get().currentId;
            const activate = !scoped || (!pending?.closed && prevId === null && !get().allTabsClosed);
            if (!options.deferOpen && activate && prevId && prevId !== id) { beforeSwitch?.(prevId); }
            // Creation commits before message admission. Move draft ownership even when its tab stays inactive.
            options.onDraftChatCreated?.(id);
            // A chat asked from ⌘K leaves New chat's own agent choice alone.
            set((s) => {
              if (options.deferOpen) { return s; }
              if (pending) {
                for (const [tab, order] of closedTabOrders) {
                  if (order.includes(NEW_CHAT_KEY)) {
                    closedTabOrders.set(tab, order.map(peer => peer === NEW_CHAT_KEY ? chat.id : peer));
                  }
                }
              }
              if (pending?.closed) {
                const order = closedTabOrders.get(NEW_CHAT_KEY);
                if (!order) { return s; } // Already evicted from the bounded history.
                closedTabOrders.delete(NEW_CHAT_KEY);
                closedTabOrders.set(chat.id, order);
                const history = s.closedTabHistory.map(tab => tab === NEW_CHAT_KEY ? chat.id : tab);
                return { closedTabHistory: history, lastClosedTabId: history.at(-1) ?? null };
              }
              const promotesDraft = !options.newChat && s.openTabIds.includes(NEW_CHAT_KEY);
              const nextOpenIds = promotesDraft ? s.openTabIds.map(tab => tab === NEW_CHAT_KEY ? chat.id : tab)
                : s.openTabIds.includes(chat.id) ? s.openTabIds : [...s.openTabIds, chat.id];
              if (!activate) { return s.allTabsClosed ? s : { openTabIds: nextOpenIds }; }
              const nextHistory = s.closedTabHistory.filter((x) => x !== chat.id);
              return {
                currentId: chat.id,
                openTabIds: nextOpenIds,
                closedTabHistory: nextHistory,
                lastClosedTabId: nextHistory.at(-1) ?? null,
                allTabsClosed: false,
                draftAgent: options.newChat ? s.draftAgent : null,
                draftSearchRules: options.newChat || s.draftSearchRules !== rules ? s.draftSearchRules : null,
              };
            });
          } catch (error) {
            return { ok: false, error: errorText(error) };
          } finally {
            if (pending === creatingDraft) { creatingDraft = null; }
          }
        }
        const chatId = id;
        const answeringId = latestStreamingAnswer(get().chats[chatId]?.chat ?? null)?.id;
        let settled = false;
        // A microtask, not now: the click that sent it finishes its own render first (the Send arrow,
        // Resend's turn), then the question shows — still before the next frame.
        queueMicrotask(() => {
          const open = get().chats[chatId];
          const shown = open?.chat;
          if (settled || !shown) { return; }
          const messages = [...withoutLocal(shown.messages), ...localPair(shown, input)];
          set((s) => ({ chats: { ...s.chats, [chatId]: { ...open, chat: { ...shown, messages, state: 'answering' } } } }));
        });
        const dropLocal = () => {
          const open = get().chats[chatId];
          if (!open?.chat) { return; }
          const messages = withoutLocal(open.chat.messages);
          if (messages === open.chat.messages) { return; }
          const chat = { ...open.chat, messages, state: isAnswering({ messages }) ? 'answering' as const : 'idle' as const };
          set((s) => ({ chats: { ...s.chats, [chatId]: { ...open, chat } } }));
        };
        try {
          const res = await client.call('POST /kb/chats/{chat_id}/messages', {
            path: { chat_id: chatId },
            body: { text: input.text, mentions: input.mentions, quotes: input.quotes, attachments: input.attachments, context,
              ...(input.selection && { selection: input.selection }),
              ...(input.text_only && { text_only: true }),
              ...(options.expectedTarget && { expected_target: options.expectedTarget }) },
          });
          settled = true;
          lastSendReceipt.set(chatId, { userId: res.user.id, answerId: res.assistant.id });
          // Q-A2: a message of your own closes a waiting question (its part_update confirms it).
          supersedeQuestions(chatId);
          merge(chatId, [res.user], res.assistant);
          patchSummary(chatId, { updated_at: res.user.created_at });
          set((s) => ({ list: [...s.list].sort(byUpdated) }));
          if (res.assistant.engine === 'hermes' && res.assistant.id !== answeringId) {
            if (!get().chats[chatId]?.chat) { void get().load(chatId); }
            options.onAwaitingOutcome?.();
            return awaitHermesOutcome(chatId, res.assistant.id);
          }
          return { ok: true, value: chatId };
        } catch (error) {
          settled = true;
          dropLocal(); // the field gets the text back (Composer)
          return {
            ok: false, error: errorText(error),
            ...(error instanceof KbApiError && error.visualRefusal && { visualRefusal: error.visualRefusal }),
          };
        }
      },

      stop: (chatId, messageId, intent = 'answer') => act(async () => {
        if (isLocal(messageId)) { return; } // not started on the backend yet: nothing to stop there
        const m = await client.call('POST /kb/chats/{chat_id}/messages/{message_id}/stop', { path: { chat_id: chatId, message_id: messageId } });
        // Shaping settles through Save. The Stop snapshot can predate newer answer events.
        if (intent === 'answer') { merge(chatId, [m]); }
      }),
      edit: (chatId, messageId, input) => act(async () => {
        const res = await client.call('POST /kb/chats/{chat_id}/messages/{message_id}/edit', {
          path: { chat_id: chatId, message_id: messageId },
          body: { text: input.text, mentions: input.mentions, quotes: input.quotes, attachments: input.attachments,
            ...(input.text_only && { text_only: true }) },
        });
        const open = get().chats[chatId];
        const current = open?.chat;
        if (current) {
          // What followed the question is gone (the `removed` events say the same to other windows).
          const kept = current.messages.filter((m) => m.seq <= res.user.seq || m.id === res.assistant.id);
          set((s) => ({ chats: { ...s.chats, [chatId]: { ...open, chat: { ...current, messages: kept } } } }));
        }
        merge(chatId, [res.user], res.assistant);
      }),
      regenerate: (chatId, messageId) => act(async () => {
        const res = await client.call('POST /kb/chats/{chat_id}/messages/{message_id}/regenerate', { path: { chat_id: chatId, message_id: messageId } });
        merge(chatId, [], res.assistant);
      }),
      resume: (chatId, messageId) => act(async () => {
        const res = await client.call('POST /kb/chats/{chat_id}/messages/{message_id}/resume', { path: { chat_id: chatId, message_id: messageId } });
        // The new answer takes the interrupted one's place (2026-10-21; `removed` tells other windows).
        const open = get().chats[chatId];
        const current = open?.chat;
        if (current) {
          const kept = current.messages.filter((m) => m.id !== messageId);
          set((s) => ({ chats: { ...s.chats, [chatId]: { ...open, chat: { ...current, messages: kept } } } }));
        }
        merge(chatId, [], res.assistant);
      }),
      saveMessage: (chatId, messageId) => act(async () => {
        const ref = await client.call('POST /kb/chats/{chat_id}/messages/{message_id}/save', { path: { chat_id: chatId, message_id: messageId } });
        const open = get().chats[chatId];
        const m = open?.chat?.messages.find((x) => x.id === messageId);
        if (m) { merge(chatId, [{ ...m, saved_page_id: ref.id }]); }
        return ref;
      }),
      saveChat: (chatId) => act(() => client.call('POST /kb/chats/{chat_id}/save', { path: { chat_id: chatId } })),
      exportChat: (chatId) => act(() => client.call('GET /kb/chats/{chat_id}/export', { path: { chat_id: chatId } })),
      rename: (chatId, title) => act(async () => {
        const s = await client.call('PATCH /kb/chats/{chat_id}', { path: { chat_id: chatId }, body: { title } });
        patchSummary(chatId, { title: s.title });
      }),
      setPinned: (chatId, pinned) => act(async () => {
        const s = await client.call('PATCH /kb/chats/{chat_id}', { path: { chat_id: chatId }, body: { pinned } });
        patchSummary(chatId, { pinned: s.pinned });
      }),
      remove: (chatId, keepExperience = true) => act(async () => {
        await client.call('DELETE /kb/chats/{chat_id}', {
          path: { chat_id: chatId }, query: { keep_experience: keepExperience },
        });
        lastSendReceipt.delete(chatId);
        const adj = adjacentSelection(get().openTabIds, chatId);
        const wasActive = get().currentId === chatId;
        const nextCurrentId = wasActive ? (adj.nextActiveId === NEW_CHAT_KEY ? null : adj.nextActiveId) : get().currentId;
        closedTabOrders.delete(chatId);
        set((s) => {
          const chats = { ...s.chats };
          delete chats[chatId];
          const nextOpenIds = s.openTabIds.filter((x) => x !== chatId);
          const nextHistory = s.closedTabHistory.filter((x) => x !== chatId);
          const nextAnchors = { ...s.readingAnchors };
          delete nextAnchors[chatId];
          return {
            list: s.list.filter((c) => c.id !== chatId),
            listTotal: Math.max(0, s.listTotal - 1),
            chats,
            currentId: nextCurrentId,
            openTabIds: nextOpenIds,
            closedTabHistory: nextHistory,
            lastClosedTabId: nextHistory.at(-1) ?? null,
            allTabsClosed: s.allTabsClosed && nextHistory.length > 0,
            readingAnchors: nextAnchors,
          };
        });
        if (wasActive && nextCurrentId && !get().chats[nextCurrentId]) { void get().load(nextCurrentId); }
      }),
      markRead: async (chatId) => {
        if ((get().list.find((c) => c.id === chatId) ?? get().chats[chatId]?.chat)?.unread === false) { return; }
        patchSummary(chatId, { unread: false });
        try {
          await client.call('POST /kb/chats/{chat_id}/read', { path: { chat_id: chatId } });
        } catch {
          /* The indicator comes back with the next list event if the backend did not record it. */
        }
      },
      setAgent: async (chatId, choice) => {
        if (!chatId) {
          set({ draftAgent: choice });
          // The next new chat starts from it too, after a restart (models screen v2).
          return act(async () => {
            await client.call('PUT /kb/chats/last-choice', { body: { engine: choice.engine, model: choice.model, effort: choice.effort } });
          });
        }
        return act(async () => {
          const s = await client.call('PATCH /kb/chats/{chat_id}', {
            path: { chat_id: chatId }, body: { engine: choice.engine, model: choice.model, effort: choice.effort },
          });
          patchSummary(chatId, { engine: s.engine, model: s.model, effort: s.effort });
        });
      },
      setDraftAgent: (choice) => set({ draftAgent: choice }),
      setDraftSearchRules: (rules) => set({ draftSearchRules: rules }),
      decide: (chatId, partId, body) => act(async () => {
        const state = get();
        if (permissionNeedsDetail(state, chatId, partId) || !pendingPermissionIds(state.chats[chatId]?.chat)?.has(partId)) {
          throw new Error('This permission request is no longer available.');
        }
        if (state.permissionDecisionsInFlight[partId]) { throw new Error('A decision for this request is being sent.'); }
        set({ permissionDecisionsInFlight: { ...state.permissionDecisionsInFlight, [partId]: body.decision } });
        try {
          const part = await decidePermission(client, partId, body);
          set((s) => ({ decisions: { ...s.decisions, [partId]: body.decision } }));
          putPart(chatId, part);
          return part;
        } finally {
          set((s) => {
            const inFlight = { ...s.permissionDecisionsInFlight };
            delete inFlight[partId];
            return { permissionDecisionsInFlight: inFlight };
          });
        }
      }),
      undo: (chatId, partId) => act(async () => {
        const part = await undoPermission(client, partId);
        putPart(chatId, part);
        return part;
      }),
      answer: (chatId, partId, body) => act(async () => {
        const part = await answerQuestion(client, partId, body);
        putPart(chatId, part);
        return part;
      }),
      applyPart: (chatId, part) => putPart(chatId, part),
      forget: (gone) => set((s) => {
        let changed = false;
        const chats: Record<string, OpenChat> = {};
        for (const [id, open] of Object.entries(s.chats)) {
          const chat = open.chat ? forgetInChat(open.chat, gone) : null;
          if (chat !== open.chat) { changed = true; }
          chats[id] = chat === open.chat ? open : { ...open, chat };
        }
        return changed ? { chats } : {};
      }),
    };
  });
}
