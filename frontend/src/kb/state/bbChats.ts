import { draftFocus } from '../api/searchRules';
import type { BbChatProvider, BbChatRequest, BbChatResponse, BbChatSend, BbLiveAssistantText } from '../../api/bbChat';
import type { AgentPlan } from '../../api/bbPlan';
import type { BridgeApi } from '../../api/bridge';
import type { KbChatSummary } from '../../api/kb/types.gen';
import { errorText } from '../api/client';
import { createBbChatClient, mergeBbChatMessages, refreshBbChatMessages } from '../api/bbChatClient';
import type { KbClient } from '../api/client';
import { showBbLiveText } from '../api/bbLiveText';
import type { AgentChoice, ChatsActions, ChatsStore, OpenChat } from './chats';
import { createBbSendIdentity } from './bbSendIdentity';
import { longPoll } from './poll';

type Dispatch = (request: BbChatRequest) => Promise<BbChatResponse>;
const providers = { codex: 'codex', hermes: 'acp-hermes-agent', opencode: 'acp-opencode' } satisfies Record<string, BbChatProvider>;
const archiveMessage = 'This conversation is read-only. Start a new chat to continue.';
function provider(choice?: AgentChoice | null): BbChatProvider | undefined {
  if (choice?.engine === 'claude_code') { throw new Error('Choose Codex, Hermes or OpenCode.'); }
  return choice ? providers[choice.engine] : undefined;
}

// IPC clones the plan on every snapshot, including ordinary answer text updates.
function reusePlan(previous: AgentPlan | undefined, next: AgentPlan | undefined) {
  if (previous && next && previous.sourceSeq === next.sourceSeq && previous.updated_at === next.updated_at
      && previous.agent === next.agent && previous.steps.length === next.steps.length
      && previous.steps.every(({ text, status }, i) => text === next.steps[i]?.text && status === next.steps[i]?.status)) {
    return previous;
  }
  return next;
}

const unsupported = (message: string) => Promise.resolve({ ok: false as const, error: message });

async function result<T>(run: () => Promise<T>) {
  try { return { ok: true as const, value: await run() }; }
  catch (error) { return { ok: false as const, error: errorText(error) }; }
}

/** Route the existing chat UI through Electron. Python remains the reader for old conversations. */
export function connectBbChats(store: ChatsStore, dispatch: Dispatch, client: KbClient, events: Pick<BridgeApi, 'bbWatch' | 'onBbChanged'> = {},
  identities = createBbSendIdentity(null, () => null)): void {
  const previous = store.getState();
  const revisions = new Map<string, number>();
  const pendingLoads = new Map<string, Promise<void>>();
  const inflight = new Set<string>();
  let listRevision = 0;
  let liveText: { id: string; update: BbLiveAssistantText } | undefined;

  const api = createBbChatClient(dispatch);

  function patchOpen(id: string, update: Partial<OpenChat>) {
    store.setState((state) => ({ chats: { ...state.chats, [id]: { ...(state.chats[id] ?? { chat: null, load: 'idle', error: null }), ...update } } }));
  }

  const readHistorical = (id: string) => client.call('GET /kb/chats/{chat_id}', {
    path: { chat_id: id }, query: { legacy_only: true },
  });

  async function read(id: string, signal?: AbortSignal) {
    const revision = (revisions.get(id) ?? 0) + 1;
    revisions.set(id, revision);
    const existing = store.getState().chats[id];
    if (!existing?.chat && existing?.load !== 'error') { patchOpen(id, { load: 'loading', error: null }); }
    const current = () => !signal?.aborted && revisions.get(id) === revision;
    try {
      const snapshot = await api.request({ op: 'snapshot', chatId: id }).catch(async (error: unknown) => {
        const chat = await readHistorical(id).catch(() => null);
        if (!chat || chat.id !== id) { throw error; }
        return { kind: 'historical' as const, chat };
      });
      let entry: Partial<OpenChat>;
      if (snapshot.kind === 'historical') {
        entry = { chat: snapshot.chat, bbSource: 'legacy' };
      } else if (snapshot.kind === 'legacy' || snapshot.kind === 'adoptable') {
        const chat = snapshot.kind === 'legacy' ? await readHistorical(id)
          : await client.call('GET /kb/chats/{chat_id}', { path: { chat_id: id } });
        if (snapshot.kind === 'adoptable' && (snapshot.chatId !== chat.id || chat.messages.length > 0)) {
          throw new Error('The pending conversation has changed. Reopen it to continue.');
        }
        entry = { chat, bbSource: snapshot.kind };
      } else if (snapshot.kind === 'snapshot') {
        const existing = store.getState().chats[id];
        const previousChat = existing?.chat;
        const nativeHistory = existing?.bbSource === 'bb' || existing?.bbSource === 'archive';
        const latest = snapshot.chat.messages;
        const messages = nativeHistory && previousChat && latest.length
          ? refreshBbChatMessages(previousChat.messages, latest) : latest;
        const retainedEarlier = !!latest[0] && !!messages[0] && messages[0].seq < latest[0].seq;
        const chat = { ...snapshot.chat, messages, plan: reusePlan(previousChat?.plan, snapshot.chat.plan) };
        const projected = liveText?.id === id && !snapshot.archived ? showBbLiveText(chat, liveText.update) : chat;
        entry = { chat: projected, bbSource: snapshot.archived ? 'archive' : 'bb', bbAdoptionChoice: undefined,
          bbRetryMessageId: snapshot.retryMessageId,
          bbOlder: retainedEarlier ? existing?.bbOlder : snapshot.older };
      } else { throw new Error('Couldn’t open this conversation.'); }
      if (current()) { patchOpen(id, { ...entry, load: 'ready', error: null }); }
    } catch (error) {
      if (current()) { patchOpen(id, { load: 'error', error: errorText(error) }); }
      throw error;
    }
  }

  function load(id: string): Promise<void> {
    const pending = pendingLoads.get(id);
    if (pending) { return pending; }
    const started = read(id).finally(() => { pendingLoads.delete(id); });
    pendingLoads.set(id, started);
    return started;
  }

  async function list(signal?: AbortSignal) {
    const revision = ++listRevision;
    if (store.getState().listLoad !== 'ready') { store.setState({ listLoad: 'loading' }); }
    try {
      const reply = await api.request({ op: 'list' }).catch(() => null);
      const sdk = reply?.kind === 'list' ? reply : undefined;
      const legacy = sdk ? {} : { legacy_only: true };
      const [recent, pinned, total] = await Promise.all([
        client.call('GET /kb/chats', { query: { ...legacy, limit: 50 } }),
        client.call('GET /kb/chats', { query: { ...legacy, limit: 8, filter: 'pinned' } }),
        client.call('GET /kb/chats/count', { query: legacy }),
      ]);
      if (signal?.aborted || listRevision !== revision) { return; }
      const bound = new Set(sdk?.boundChatIds);
      const rows = new Map<string, KbChatSummary>();
      for (const chat of [...recent, ...pinned]) { if (!bound.has(chat.id)) { rows.set(chat.id, chat); } }
      for (const chat of sdk?.chats ?? []) { rows.set(chat.id, chat); }
      store.setState({ list: [...rows.values()].sort((a, b) => b.updated_at.localeCompare(a.updated_at)),
        listTotal: Math.max(rows.size, total - bound.size + (sdk?.chats.length ?? 0)), listLoad: 'ready', listError: null });
    } catch (error) {
      if (!signal?.aborted && listRevision === revision) { store.setState({ listLoad: 'error', listError: errorText(error) }); }
      throw error;
    }
  }

  async function sourceOf(id: string) {
    if (!store.getState().chats[id]?.bbSource) { await read(id); }
    return store.getState().chats[id]?.bbSource;
  }
  async function editable(id: string) {
    if (await sourceOf(id) !== 'bb') { throw new Error(archiveMessage); }
  }

  const send: ChatsActions['send'] = (input, context, options = {}) => result(async () => {
    const state = store.getState();
    const chatId = options.draftChatId !== undefined ? options.draftChatId : options.newChat ? null : state.currentId;
    const source = chatId ? await sourceOf(chatId) : undefined;
    if (chatId && source !== 'adoptable') { await editable(chatId); }
    const open = chatId ? store.getState().chats[chatId] : undefined;
    const choice = options.expectedTarget ?? (source === 'adoptable' ? open?.bbAdoptionChoice ?? options.initialAgent ?? open?.chat
      : chatId ? null : options.newChat ? options.initialAgent ?? state.draftAgent : state.draftAgent ?? options.initialAgent);
    const group = !chatId && !options.newChat ? state.draftGroup : null;
    const rules = !chatId && !options.newChat && state.draftSearchRules;
    const scope = group ? { kind: 'group' as const, folder_id: group.id }
      : options.recordingMaterialId ? { kind: 'session' as const, material_id: options.recordingMaterialId }
        : context.open_material_id ? { kind: 'material' as const, material_id: context.open_material_id }
          : { kind: 'all' as const };
    const draft: Omit<BbChatSend, 'requestId'> = {
      op: 'send', ...(chatId && { chatId }), ...(chatId && options.steer && { mode: 'steer' as const }), input, context: group ? {} : context, providerId: provider(choice),
      ...(!chatId && { scope }),
      ...(choice && { model: choice.model, reasoning: choice.effort }),
      ...(rules && { searchRules: { ...draftFocus(rules), sources_only: rules.sources_only, sources: rules.sources.map((ref) => ref.id),
        excluded: rules.excluded.map((ref) => ref.id), web: rules.web } }),
    };
    const slot = chatId ?? (group ? `composer:folder:${group.id}` : options.newChat ? 'search:new' : 'composer:new');
    if (inflight.has(slot)) { throw new Error('Your message is already being sent.'); }
    inflight.add(slot);
    let activate = !options.deferOpen;
    const unsubscribe = store.subscribe((next) => {
      if (next.currentId !== state.currentId || next.allTabsClosed !== state.allTabsClosed
          || next.draftGroup?.id !== state.draftGroup?.id) { activate = false; }
    });
    try {
      const pending = await identities.begin(slot, JSON.stringify(draft));
      const sent = await dispatch({ ...draft, requestId: pending.id });
      if (sent.kind === 'error') {
        // Main marks an ambiguous native delivery explicitly. A rejected admission may be edited.
        if (!sent.retainRequestId) { pending.finish(); }
        throw new Error(sent.message);
      }
      if (sent.kind !== 'sent') { throw new Error('Couldn’t confirm message delivery. Your draft was kept.'); }
      if (sent.delivery === 'uncertain') { throw new Error('Delivery is unconfirmed. Retry the same draft to check it.'); }
      pending.finish();
      if (!chatId) {
        options.onDraftChatCreated?.(sent.chatId);
        if (activate && options.launch) { await options.launch(() => store.getState().open(sent.chatId)); }
        else if (activate) { store.getState().open(sent.chatId); }
        else if (!options.deferOpen) {
          store.setState((next) => next.allTabsClosed || next.openTabIds.includes(sent.chatId) ? {} : { openTabIds: [...next.openTabIds, sent.chatId] });
        }
        if (!options.newChat && state.draftAgent === store.getState().draftAgent) { store.setState({ draftAgent: null }); }
        if (rules && rules === store.getState().draftSearchRules) { store.setState({ draftSearchRules: null }); }
        if (group && group === store.getState().draftGroup) { store.setState({ draftGroup: null }); }
      }
      // The persisted receipt commits the draft even if a subsequent detail request loses its socket.
      void read(sent.chatId).catch(() => undefined);
      void list().catch(() => undefined);
      return sent.chatId;
    } finally { inflight.delete(slot); unsubscribe(); }
  });

  async function mutate(request: BbChatRequest & { chatId: string }) {
    await editable(request.chatId);
    const reply = await api.request(request);
    if (reply.kind !== 'done') { throw new Error('Couldn’t confirm this chat action.'); }
    await read(request.chatId);
    void list().catch(() => undefined);
  }


  store.setState({
    send,
    load: async (id) => { await load(id).catch(() => undefined); },
    loadOlder: (id) => result(async () => {
      const open = store.getState().chats[id];
      const before = open?.bbOlder;
      if (!before || !open.chat) { return; }
      const page = await api.request({ op: 'snapshot', chatId: id, before });
      if (page.kind !== 'snapshot' || page.chat.id !== id) { throw new Error('Couldn’t load earlier messages.'); }
      const current = store.getState().chats[id];
      if (!current?.chat || current.bbOlder?.anchorId !== before.anchorId || current.bbOlder.anchorSeq !== before.anchorSeq) { return; }
      if (page.older?.anchorId === before.anchorId && page.older.anchorSeq === before.anchorSeq) { throw new Error('This history page has changed. Reopen the chat.'); }
      patchOpen(id, { chat: { ...current.chat, messages: mergeBbChatMessages(page.chat.messages, current.chat.messages) }, bbOlder: page.older, bbExpanded: true });
    }),
    follow: (id) => {
      const controller = new AbortController();
      let dirty = false;
      let reading = false;
      let firstPoll = true;
      const refresh = async () => {
        dirty = true;
        if (reading) { return; }
        reading = true;
        try {
          while (dirty && !controller.signal.aborted) {
            dirty = false;
            await (pendingLoads.get(id) ?? read(id, controller.signal));
          }
        } finally { reading = false; }
      };
      const unsubscribe = events.onBbChanged?.((changed, update) => {
        if (id !== changed || controller.signal.aborted || store.getState().currentId !== id) { return; }
        if (update) {
          liveText = { id, update };
          const open = store.getState().chats[id];
          if (open?.bbSource === 'bb' && open.chat) {
            const next = showBbLiveText(open.chat, update);
            if (next !== open.chat) { patchOpen(id, { chat: next }); }
          }
          return;
        }
        void refresh().catch(() => undefined);
      });
      const poll = longPoll(async (cursor) => {
        if (firstPoll) {
          firstPoll = false;
          const open = store.getState().chats[id];
          // open() can finish an initial snapshot before this effect runs. Its failure
          // enters the same backoff as a failure observed by this follower.
          if (!pendingLoads.has(id) && open?.load === 'error') {
            throw new Error(open.error ?? 'Couldn’t open this conversation.');
          }
        }
        await refresh();
        const source = store.getState().chats[id]?.bbSource;
        if (source === 'bb' && !controller.signal.aborted) { await events.bbWatch?.(id); }
        return { cursor, changed: false, done: source === 'legacy' || source === 'archive' };
      }, 0);
      return () => {
        controller.abort();
        if (liveText?.id === id) { liveText = undefined; }
        poll();
        unsubscribe?.();
        void events.bbWatch?.(null).catch(() => undefined);
      };
    },
    loadList: async () => { await list().catch(() => undefined); },
    startListPoll: () => longPoll(async (cursor, _wait, signal) => {
      await list(signal);
      return { cursor, changed: false };
    }, 0),
    saveMessage: (chatId, messageId) => result(async () => {
      const source = await sourceOf(chatId);
      if (source === 'legacy') {
        const reply = await previous.saveMessage(chatId, messageId);
        if (!reply.ok) { throw new Error(reply.error); }
        return reply.value;
      }
      const reply = await api.request({ op: 'saveAnswer', chatId, messageId });
      if (reply.kind !== 'saved') { throw new Error('Couldn’t save this answer.'); }
      return reply.page;
    }),
    saveChat: (chatId) => result(async () => {
      if (await sourceOf(chatId) === 'legacy') {
        const reply = await previous.saveChat(chatId);
        if (!reply.ok) { throw new Error(reply.error); }
        return reply.value;
      }
      const reply = await api.request({ op: 'saveChat', chatId });
      if (reply.kind !== 'saved') { throw new Error('Couldn’t save this conversation.'); }
      return reply.page;
    }),
    exportChat: (chatId, format = 'markdown') => result(async () => {
      if (await sourceOf(chatId) === 'legacy') {
        const reply = await previous.exportChat(chatId, format);
        if (!reply.ok) { throw new Error(reply.error); }
        return reply.value;
      }
      const reply = await api.request({ op: 'export', chatId, format });
      if (reply.kind !== 'export') { throw new Error('Couldn’t export this conversation.'); }
      return { file_name: reply.file_name, content: reply.content, format: reply.format };
    }),
    stop: (chatId) => result(() => mutate({ op: 'stop', chatId })),
    regenerate: (chatId, messageId) => result(() => mutate({ op: 'retry', chatId, messageId })),
    resume: (chatId, messageId) => result(() => mutate({ op: 'retry', chatId, messageId })),
    edit: () => unsupported('Editing earlier messages is unavailable in this chat.'),
    rename: (chatId, title) => result(() => mutate({ op: 'rename', chatId, title })),
    setPinned: (chatId, pinned) => result(() => mutate({ op: 'pin', chatId, pinned })),
    setArchived: (chatId, archived) => result(async () => {
      const source = await sourceOf(chatId);
      if (source === 'legacy') {
        const reply = await previous.setArchived(chatId, archived);
        if (!reply.ok) { throw new Error(reply.error); }
        return;
      }
      if (source !== 'bb' && source !== 'archive') { throw new Error(archiveMessage); }
      const reply = await api.request({ op: archived ? 'archive' : 'restore', chatId });
      if (reply.kind !== 'done') { throw new Error('Couldn’t confirm this chat action.'); }
      await read(chatId);
      await list();
    }),
    remove: (chatId) => result(async () => {
      await mutate({ op: 'archive', chatId });
      store.getState().closeTab(chatId);
    }),
    markRead: async (chatId) => {
      if (!store.getState().list.some((chat) => chat.id === chatId && chat.unread)) { return; }
      await result(() => mutate({ op: 'markRead', chatId }));
    },
    setAgent: (chatId, choice) => !chatId ? previous.setAgent(null, choice) : result(async () => {
      if (await sourceOf(chatId) === 'adoptable') {
        provider(choice);
        patchOpen(chatId, { bbAdoptionChoice: choice });
        return;
      }
      await editable(chatId);
      if (choice.engine !== store.getState().chats[chatId]?.chat?.engine) { throw new Error('Start a new chat to change the agent.'); }
      await mutate({ op: 'configure', chatId, model: choice.model, reasoning: choice.effort });
    }),
  });
}
