import { createHash, randomUUID } from 'node:crypto';
import type { BbChatProvider, BbChatRequest, BbChatResponse, BbChatSend } from '../../frontend/src/api/bbChat';
import type { KbChatSummary } from '../../frontend/src/api/kb/types.gen';
import type { BbChatBinding, BbChatBindings } from './chatBindings';
import type { ChatSendRecord, ChatSendStore } from './chatOutbox';
import type { BbChatSdk, ChatSdkPrompt, ChatSdkQueueItem, ChatSdkThread, ChatSdkTimeline } from './chatSdk';
import { assistantTurnSequences, isReservation, projectChatRows } from './chatTimeline';

const HOLD_MS = 100 * 365 * 24 * 60 * 60 * 1000;
const PERMISSION_MODE = 'accept-edits' as const;
const ENGINES = { codex: 'codex', 'acp-hermes-agent': 'hermes', 'acp-opencode': 'opencode' } as const;

export interface BbChatSession {
  client: BbChatSdk;
  hostId: string;
  projectId: string;
  workspace: string;
}
export interface BbChatServiceOptions {
  getSession: () => BbChatSession | undefined;
  bindings: BbChatBindings;
  outbox: ChatSendStore;
}

export class BbChatError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}
const fail = (code: string, message: string): never => { throw new BbChatError(code, message); };
const pendingTitle = (chatId: string) => `SKAZ pending ${chatId}`;
const reservation = (requestId: string) => `[SKAZ reserved request: ${requestId}]`;
const receipt = (requestId: string) => `SKAZ transport receipt ${requestId}`;

function hasReceipt(input: unknown, requestId: string): boolean {
  return Array.isArray(input) && input.some((entry: unknown) => entry !== null && typeof entry === 'object'
    && 'type' in entry && entry.type === 'text' && 'visibility' in entry && entry.visibility === 'agent-only'
    && 'text' in entry && entry.text === receipt(requestId));
}

function hiddenReservation(item: ChatSdkQueueItem): boolean {
  return isReservation(queueText(item)) || (typeof item.sendAt === 'number' && item.sendAt > Date.now() + HOLD_MS / 2);
}
const active = (thread: ChatSdkThread) => ['active', 'starting', 'stopping'].includes(thread.status);

function asSummary(thread: ChatSdkThread, binding: BbChatBinding): KbChatSummary {
  const created = new Date(thread.createdAt).toISOString();
  const updated = new Date(thread.updatedAt).toISOString();
  const scope = binding.scope;
  const title = thread.title && thread.title !== pendingTitle(binding.chat_id) ? thread.title : binding.title;
  return {
    id: binding.chat_id, title, pinned: thread.pinnedAt !== null, engine: ENGINES[binding.provider_id],
    model: binding.model, effort: null, discuss_finding: binding.discuss_finding,
    created_at: created, updated_at: updated, last_preview: '', recording_material_id: scope.kind === 'session' ? scope.material_id : binding.recording_material_id ?? null,
    folder_ids: scope.kind === 'group' ? [scope.folder_id] : [], state: active(thread) ? 'answering' : 'idle',
    unread: (thread.latestAttentionAt ?? 0) > (thread.lastReadAt ?? 0), waiting_for_user: thread.hasPendingInteraction === true,
  };
}

function queueText(item: ChatSdkQueueItem): string {
  return item.content.flatMap((part) => part.type === 'text' && part.visibility !== 'agent-only' && typeof part.text === 'string'
    ? [part.text] : []).join('\n');
}
function findQueue(items: Array<ChatSdkQueueItem>, requestId: string): ChatSdkQueueItem | undefined {
  return items.find((item) => queueText(item) === reservation(requestId));
}
function digest(request: BbChatSend): string {
  const { chatId, input, context, providerId, model, reasoning, scope, mode, searchRules } = request;
  return createHash('sha256').update(JSON.stringify([chatId, input, context, providerId, model, reasoning, scope, mode, searchRules])).digest('hex');
}
function titleFrom(text: string) {
  return text.replaceAll(/\s+/gu, ' ').trim().slice(0, 100) || 'Chat';
}
function mustSupportInput(request: BbChatSend, composer: boolean): void {
  if (request.searchRules?.as_global || (request.chatId && request.searchRules && Object.keys(request.searchRules).length > 0)) {
    fail('BB_SEARCH_RULES_UNAVAILABLE', 'These search rule changes are unavailable in this chat. Your draft is still here.');
  }
  if (!composer && (request.input.attachments.length > 0 || request.input.selection)) {
    fail('BB_INPUT_UNAVAILABLE', 'Attachments and selections cannot be sent in this chat yet. Your draft is still here.');
  }
  const { open_material_id, open_page_id, open_study_id } = request.context;
  const contextIsScope = !open_page_id && !open_study_id && (!open_material_id
    || (!request.scope || ((request.scope.kind === 'session' || request.scope.kind === 'material') && request.scope.material_id === open_material_id)));
  if (!composer && (request.input.mentions.length || request.input.quotes.length || !contextIsScope)) {
    fail('BB_CONTEXT_UNAVAILABLE', 'This chat cannot include the selected references yet. Your draft is still here.');
  }
  if (!request.input.text.trim() && request.input.attachments.length === 0) { fail('BB_EMPTY_MESSAGE', 'Write a message before sending.'); }
}

function checkBinding(bound: BbChatBinding, conn: BbChatSession, forWrite = true): void {
  if (bound.project_id !== conn.projectId || bound.host_id !== conn.hostId) {
    fail('BB_CHAT_UNAVAILABLE', 'This chat belongs to a different library or workspace.');
  }
  if (forWrite && bound.archived_at_ms !== null) { fail('BB_CHAT_ARCHIVED', 'Restore this chat before making changes.'); }
}
function checkThread(bound: BbChatBinding, thread: ChatSdkThread): void {
  if (thread.id !== bound.thread_id || thread.projectId !== bound.project_id || thread.providerId !== bound.provider_id) {
    fail('BB_CHAT_MISMATCH', 'The chat engine reported a different chat.');
  }
}
async function reservedThread(conn: BbChatSession, chatId: string): Promise<ChatSdkThread | undefined> {
  const title = pendingTitle(chatId);
  for (let offset = 0; offset < 1000; offset += 100) {
    const rows = await conn.client.threads.list({ projectId: conn.projectId, includeHidden: true, offset, limit: 100 });
    const matching = rows.filter((row) => row.title === title && row.projectId === conn.projectId);
    if (matching.length > 1) { fail('BB_DUPLICATE_RESERVATION', 'The chat engine reported conflicting pending chats.'); }
    if (matching.length === 1 || rows.length < 100) { return matching[0]; }
  }
  return undefined;
}
function result(row: ChatSendRecord, delivery: 'sent' | 'queued' | 'uncertain'): BbChatResponse {
  return { kind: 'sent', chatId: row.chatId, requestId: row.requestId, delivery };
}


async function completedTurns(threads: BbChatSdk['threads'], threadId: string, timeline: ChatSdkTimeline) {
  const pending = assistantTurnSequences(timeline.rows);
  const completed = new Set<string>();
  if (!pending.size) { return completed; }
  const afterSeq = Math.max(0, Math.min(...pending.values()) - 1);
  let beforeSeq = timeline.maxSeq + 1;
  for (let pages = 0; pending.size && pages < 10; pages++) {
    const events = await threads.events.list({ threadId, order: 'desc', limit: 100, types: ['turn/completed'],
      beforeSeq, afterSeq });
    for (const event of events) {
      const { data, scope, seq } = event;
      const turnId = scope?.kind === 'turn' ? scope.turnId : undefined;
      const answerSeq = turnId ? pending.get(turnId) : undefined;
      if (event.threadId !== threadId || event.type !== 'turn/completed' || !turnId || answerSeq === undefined
        || typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq > timeline.maxSeq || seq < answerSeq) { continue; }
      pending.delete(turnId);
      if (data !== null && typeof data === 'object' && 'status' in data && data.status === 'completed') {
        completed.add(turnId);
      }
    }
    if (!pending.size || events.length < 100) { return completed; }
    const next = events.at(-1)?.seq;
    if (typeof next !== 'number' || !Number.isSafeInteger(next) || next >= beforeSeq || next <= afterSeq) {
      return fail('BB_CONTENT_UNAVAILABLE', 'Couldn’t verify the conversation history.');
    }
    beforeSeq = next;
  }
  if (pending.size) { return fail('BB_CONTENT_UNAVAILABLE', 'This conversation exceeds the export size limit.'); }
  return completed;
}


export function createBbChatService(options: BbChatServiceOptions) {
  const { getSession, bindings, outbox } = options;
  const pending = new Map<string, { fingerprint: string; reply: Promise<BbChatResponse> }>();

  function session(): BbChatSession {
    return getSession() ?? fail('BB_NOT_READY', 'The chat engine is still starting.');
  }
  async function reserve(request: BbChatSend, conn: BbChatSession, row: ChatSendRecord, bound: BbChatBinding | null, plannedProvider: BbChatProvider) {
    const threads = conn.client.threads;
    if (bound) {
      if (request.providerId && request.providerId !== bound.provider_id) { fail('BB_PROVIDER_FIXED', 'Start a new chat to use a different agent.'); }
      checkBinding(bound, conn);
      row.threadId = bound.thread_id;
    }
    if (row.phase === 'reserve') {
      row.phase = 'reserving';
      outbox.save(row);
      const task: Array<ChatSdkPrompt> = [{ type: 'text', text: reservation(row.requestId) }];
      const execution = { permissionMode: PERMISSION_MODE, model: request.model ?? undefined, reasoningLevel: request.reasoning ?? undefined };
      try {
        if (row.threadId) {
          const reply = await threads.send({ ...execution, threadId: row.threadId, input: task, mode: 'queue-if-active', sendAt: Date.now() + HOLD_MS });
          row.queuedId = reply.delivery === 'queued' ? reply.queuedMessage?.id ?? null : null;
        } else {
          const thread = await threads.spawn({ ...execution, projectId: conn.projectId, providerId: plannedProvider,
            input: task, title: pendingTitle(row.chatId), visibility: 'hidden', sendAt: Date.now() + HOLD_MS,
            environment: { type: 'host', hostId: conn.hostId, workspace: { type: 'unmanaged', path: conn.workspace } } });
          if (thread.providerId !== plannedProvider || thread.projectId !== conn.projectId) {
            fail('BB_PROVIDER_MISMATCH', 'The chat engine reported a different agent.');
          }
          row.threadId = thread.id;
        }
        outbox.save(row);
      } catch (error) { if (error instanceof BbChatError) { throw error; } }
    }
    if (!row.threadId) {
      const found = await reservedThread(conn, row.chatId);
      if (!found) { return null; }
      if (found.providerId !== plannedProvider) { fail('BB_PROVIDER_MISMATCH', 'The chat engine reported a different agent.'); }
      row.threadId = found.id;
      outbox.save(row);
    }
    if (!row.queuedId) {
      row.queuedId = findQueue(await threads.queuedMessages.list({ threadId: row.threadId }), row.requestId)?.id ?? null;
      if (!row.queuedId) { return null; }
    }
    row.phase = 'reserved';
    outbox.save(row);
    return row.threadId;
  }

  async function send(request: BbChatSend, fingerprint: string): Promise<BbChatResponse> {
    const previous = outbox.get(request.requestId);
    if (previous && previous.fingerprint !== fingerprint) { fail('BB_REQUEST_IN_USE', 'This send ID belongs to a different draft.'); }
    if (previous?.phase === 'sent' || previous?.phase === 'queued') { return result(previous, previous.phase); }
    const knownId = request.chatId ?? previous?.chatId;
    let bound = knownId ? await bindings.find(knownId) : null;
    const adoption = !bound && request.chatId ? await bindings.adoption?.(request.chatId) : null;
    if (!bound && !adoption && request.chatId) {bound = await bindings.find(request.chatId); }
    if (!previous && request.chatId && !bound && !adoption) { return { kind: 'legacy', chatId: request.chatId }; }
    mustSupportInput(request, bindings.compose !== undefined);
    const scope = adoption?.scope ?? request.scope ?? (request.context.open_material_id
      ? { kind: 'material' as const, material_id: request.context.open_material_id } : null);
    if (!bound && !adoption && scope?.kind === 'finding') {
      fail('BB_SCOPE_REQUIRED', 'Open the finding from Explore before starting a discussion.');
    }
    if (bound && request.scope && JSON.stringify(request.scope) !== JSON.stringify(bound.scope)) {
      fail('BB_SCOPE_CHANGED', 'This chat is already using a different library scope.');
    }
    if (!bound && !scope) { fail('BB_SCOPE_REQUIRED', 'Choose what this chat can read.'); }
    const provider = bound?.provider_id ?? request.providerId
      ?? fail('BB_PROVIDER_REQUIRED', 'Choose Codex, Hermes, or OpenCode before sending. Your draft is still here.');
    const conn = session();
    const threads = conn.client.threads;
    if (bound) {checkBinding(bound, conn); }
    const row = previous ?? { requestId: request.requestId, chatId: request.chatId ?? randomUUID(), fingerprint,
      phase: 'reserve', threadId: null, queuedId: null } satisfies ChatSendRecord;
    if (!previous) {outbox.save(row); }
    if (row.phase === 'sending') {
      if (!row.threadId || !row.queuedId || !bound) { return result(row, 'uncertain'); }
      checkThread(bound, await threads.get({ threadId: row.threadId }));
      const item = (await threads.queuedMessages.list({ threadId: row.threadId })).find(({ id }) => id === row.queuedId);
      if (item?.sendAt === null && hasReceipt(item.content, request.requestId)) {
        row.phase = 'queued';
        outbox.save(row);
        return result(row, 'queued');
      }
      const events = await threads.events.list({ threadId: row.threadId, order: 'desc', limit: 100, types: ['client/turn/requested'] });
      const accepted = events.some(({ type, data }) => type === 'client/turn/requested' && data && typeof data === 'object'
        && 'input' in data && hasReceipt(data.input, request.requestId));
      if (accepted) {
        row.phase = 'sent';
        outbox.save(row);
        return result(row, 'sent');
      }
      // A still-held row can be released by CAS. A missing row is ambiguous until the event appears.
      if (!item || !hiddenReservation(item)) { return result(row, 'uncertain'); }
    }
    const threadId = row.phase === 'reserved' || row.phase === 'sending' ? row.threadId : await reserve(request, conn, row, bound, provider);
    if (!threadId || !row.queuedId) { return result(row, 'uncertain'); }
    if (!bound) {
      const selectedScope = scope ?? fail('BB_SCOPE_REQUIRED', 'Choose what this chat can read.');
      bound = await bindings.bind({ chat_id: row.chatId, thread_id: threadId, project_id: conn.projectId, host_id: conn.hostId,
        provider_id: provider, scope: selectedScope, title: adoption?.title ?? titleFrom(request.input.text),
        model: request.model ?? undefined, search_rules: request.searchRules });
      checkBinding(bound, conn);
    }
    const thread = await threads.get({ threadId });
    checkThread(bound, thread);
    const prepared = await bindings.compose?.(bound, request);
    const target = { threadId, queuedMessageId: row.queuedId };
    const item = (await threads.queuedMessages.list({ threadId })).find((entry) => entry.id === target.queuedMessageId);
    if (!item) { return result(row, 'uncertain'); }
    await bindings.authorize(bound, request.requestId);
    const input: Array<ChatSdkPrompt> = [
      { type: 'text', text: request.input.text.trim() ? request.input.text : 'Review the attached material.' },
      { type: 'text', text: receipt(request.requestId), visibility: 'agent-only' },
    ];
    if (prepared) {input.push({ type: 'text', text: prepared, visibility: 'agent-only' }); }
    if (!request.chatId || adoption || thread.title === pendingTitle(row.chatId)) { await threads.update({ threadId, title: bound.title, visibility: 'visible' }); }
    row.phase = 'sending';
    outbox.save(row);
    try {
      if (request.mode === 'steer') {
        await threads.queuedMessages.update({ ...target, expectedUpdatedAt: item.updatedAt, input });
        const delivered = await threads.queuedMessages.send({ ...target, mode: 'steer' });
        row.phase = delivered.delivery;
      } else {
        // BB atomically replaces the held payload and schedules a drain when its send time is cleared.
        await threads.queuedMessages.update({ ...target, expectedUpdatedAt: item.updatedAt, input, sendAt: null });
        row.phase = 'queued';
      }
      outbox.save(row);
      return result(row, row.phase);
    } catch { return result(row, 'uncertain'); }
  }

  async function list(request: Extract<BbChatRequest, { op: 'list' }>): Promise<BbChatResponse> {
    const bound = await bindings.list();
    if (!bound.length) { return { kind: 'list', chats: [], boundChatIds: [] }; }
    const conn = session();
    const byThread = new Map(bound.filter((row) => row.project_id === conn.projectId && row.host_id === conn.hostId
      && (request.includeArchived || row.archived_at_ms === null)).map((row) => [row.thread_id, row]));
    const query = request.search?.trim() ?? '';
    const threads = conn.client.threads;
    const found: Array<ChatSdkThread> = [];
    if (query.length >= 2 && byThread.size > 0) {
      const result = await threads.search({ query, limitPerGroup: 100 });
      found.push(...[...result.active.results, ...result.archived.results].map((match) => match.thread));
    } else {
      const ids = [...byThread.keys()];
      for (let i = 0; i < ids.length; i += 100) {
        found.push(...await threads.list({ projectId: conn.projectId, includeHidden: true, limit: 100, threadIds: ids.slice(i, i + 100) }));
      }
    }
    const chats = found.flatMap((thread) => {
      if (thread.visibility === 'hidden') { return []; }
      const row = byThread.get(thread.id);
      if (!row) { return []; }
      checkThread(row, thread);
      const summary = asSummary(thread, row);
      return query.length === 1 && !summary.title.toLocaleLowerCase().includes(query.toLocaleLowerCase()) ? [] : [summary];
    });
    return { kind: 'list', chats, boundChatIds: bound.map(({ chat_id }) => chat_id) };
  }

  async function snapshot(request: Extract<BbChatRequest, { op: 'snapshot' }>, row: BbChatBinding, conn: BbChatSession, raw = false): Promise<BbChatResponse> {
    const threads = conn.client.threads;
    const threadId = row.thread_id;
    const thread = await threads.get({ threadId });
    checkThread(row, thread);
    const timeline = await threads.timeline({ threadId, includeNestedRows: true, segmentLimit: 40,
      beforeAnchorSeq: request.before?.anchorSeq, beforeAnchorId: request.before?.anchorId });
    const summary = asSummary(thread, row);
    if (!request.before) {
      const execution = await threads.defaultExecutionOptions({ threadId }).catch(() => null);
      if (execution) {
        summary.model = execution.model;
        summary.effort = execution.reasoningLevel;
      }
      if (threads.interactions && summary.state === 'answering') {
        const interactions = await threads.interactions.list({ threadId }).catch(() => []);
        summary.waiting_for_user ||= interactions.some(({ status }) => status === 'pending');
      }
    }
    const messages = await projectChatRows(timeline.rows, { engine: summary.engine, model: summary.model,
      completedAnswerTurns: raw ? await completedTurns(threads, threadId, timeline) : undefined,
      live: !raw && summary.state === 'answering' && request.before === undefined,
      resolveSources: (refs) => raw ? Promise.resolve([]) : bindings.resolveSources(row, refs),
      resolveAnswerParts: raw || !bindings.resolveAnswerParts ? undefined
        : (answers) => bindings.resolveAnswerParts?.(row, answers) ?? Promise.resolve([]),
    });
    const last = messages.filter((message) => message.role !== 'system' && message.parts.some((part) => part.type === 'text')).at(-1);
    const text = last?.parts.find((part) => part.type === 'text');
    if (text?.type === 'text') { summary.last_preview = text.text.slice(0, 180); }
    return { kind: 'snapshot', source: 'bb', archived: row.archived_at_ms !== null, older: timeline.timelinePage.olderCursor,
      chat: { ...summary, messages, cursor: timeline.maxSeq } };
  }

  async function fork(request: Extract<BbChatRequest, { op: 'fork' }>, conn: BbChatSession, bound: BbChatBinding): Promise<BbChatResponse> {
    if (bound.scope.kind === 'finding') {
      return fail('BB_FINDING_BRANCH_UNAVAILABLE', 'Start another discussion from this finding to continue.');
    }
    const fingerprint = createHash('sha256').update(JSON.stringify(request)).digest('hex');
    const existing = outbox.get(request.requestId);
    if (existing && existing.fingerprint !== fingerprint) { fail('BB_REQUEST_IN_USE', 'This send ID belongs to a different action.'); }
    const row = existing ?? { requestId: request.requestId, chatId: randomUUID(), fingerprint, phase: 'reserving', threadId: null, queuedId: null };
    if (existing?.phase === 'sent') { return { kind: 'forked', chatId: row.chatId }; }
    if (!existing) {
      outbox.save(row);
      try {
        const created = await conn.client.threads.fork({ sourceThreadId: bound.thread_id, sourceSeqEnd: request.throughSeq,
          visibility: 'hidden', title: pendingTitle(row.chatId), permissionMode: PERMISSION_MODE });
        row.threadId = created.id;
        outbox.save(row);
      } catch { /* Recover from a lost response by locating the hidden draft. */ }
    }
    const thread = row.threadId ? await conn.client.threads.get({ threadId: row.threadId }) : await reservedThread(conn, row.chatId);
    if (!thread) { return fail('BB_FORK_UNCERTAIN', 'The agent did not confirm this branch.'); }
    if (thread.projectId !== conn.projectId || thread.providerId !== bound.provider_id) {
      return fail('BB_CHAT_MISMATCH', 'The chat engine reported a different branch.');
    }
    const branch = await bindings.bind({ chat_id: row.chatId, thread_id: thread.id, project_id: conn.projectId,
      host_id: conn.hostId, provider_id: bound.provider_id, scope: bound.scope, title: `Branch of ${bound.title}` });
    checkThread(branch, thread);
    await conn.client.threads.update({ threadId: thread.id, title: branch.title, visibility: 'visible' });
    row.phase = 'sent';
    outbox.save(row);
    return { kind: 'forked', chatId: row.chatId };
  }

  function sameRequest(requestId: string, fingerprint: string, run: () => Promise<BbChatResponse>) {
    const previous = pending.get(requestId);
    if (previous) {
      if (previous.fingerprint !== fingerprint) { fail('BB_REQUEST_IN_USE', 'This send ID belongs to a different draft.'); }
      return previous.reply;
    }
    const reply = run().finally(() => pending.delete(requestId));
    pending.set(requestId, { fingerprint, reply });
    return reply;
  }

  async function handle(request: BbChatRequest, raw: boolean): Promise<BbChatResponse> {
    if (request.op === 'list') { return list(request); }
    if (request.op === 'saveAnswer' || request.op === 'saveChat' || request.op === 'export' || request.op === 'deleteArchived') {
      return fail('BB_CHAT_CONTENT_UNAVAILABLE', 'This chat action is still starting.');
    }
    if (request.op === 'send') {
      const fingerprint = digest(request);
      return sameRequest(request.requestId, fingerprint, () => send(request, fingerprint));
    }
    const row = await bindings.find(request.chatId);
    if (!row) {
      if (request.op === 'snapshot') {
        const adoption = await bindings.adoption?.(request.chatId);
        if (adoption) { return { kind: 'adoptable', chatId: request.chatId, ...adoption }; }
      }
      if (request.op === 'snapshot' && bindings.legacySnapshot) {
        const chat = await bindings.legacySnapshot(request.chatId);
        if (chat) { return { kind: 'snapshot', source: 'archive', archived: true, chat, older: null }; }
      }
      return { kind: 'legacy', chatId: request.chatId };
    }
    const conn = session();
    checkBinding(row, conn, request.op !== 'snapshot' && request.op !== 'restore' && request.op !== 'archive');
    const threads = conn.client.threads;
    const threadId = row.thread_id;
    if (request.op === 'snapshot') { return snapshot(request, row, conn, raw); }
    if (request.op === 'fork') { return sameRequest(request.requestId, createHash('sha256').update(JSON.stringify(request)).digest('hex'),
      () => fork(request, conn, row)); }
    switch (request.op) {
      case 'stop': await threads.stop({ threadId }); break;
      case 'retry': await bindings.authorize(row, randomUUID()); await threads.retry({ threadId }); break;
      case 'archive':
        if (row.archived_at_ms === null) {
          const thread = await threads.get({ threadId });
          checkThread(row, thread);
          if (active(thread) || (await threads.queuedMessages.list({ threadId })).some((entry) => !hiddenReservation(entry))) {
            fail('BB_CHAT_BUSY', 'Stop the agent and clear pending messages before archiving this chat.');
          }
          await bindings.archive(row);
        }
        break;
      case 'restore': await bindings.restore(row); break;
      case 'markRead': await threads.markRead({ threadId }); break;
      case 'configure': await threads.update({ threadId, model: request.model, reasoningLevel: request.reasoning }); break;
      case 'rename': await threads.update({ threadId, title: request.title }); break;
      case 'pin': await (request.pinned ? threads.pin({ threadId }) : threads.unpin({ threadId })); break;
      case 'queue': {
        const items = (await threads.queuedMessages.list({ threadId })).flatMap((item) => {
          const text = queueText(item);
          return hiddenReservation(item) ? [] : [{ id: item.id, text, createdAt: item.createdAt }];
        });
        return { kind: 'queue', items };
      }
      case 'queueDelete': case 'queueSend': {
        const item = (await threads.queuedMessages.list({ threadId })).find(({ id }) => id === request.queuedId);
        if (!item || hiddenReservation(item)) { return fail('BB_QUEUE_ITEM_UNAVAILABLE', 'This pending message is no longer available.'); }
        const target = { threadId, queuedMessageId: item.id };
        if (request.op === 'queueDelete') { await threads.queuedMessages.delete(target); }
        else { await bindings.authorize(row, randomUUID()); await threads.queuedMessages.send({ ...target, mode: 'auto' }); }
        break;
      }
    }
    return { kind: 'done' };
  }

  async function dispatch(request: BbChatRequest, raw = false): Promise<BbChatResponse> {
    try { return await handle(request, raw); }
    catch (error) {
      const canRecover = request.op === 'send' || request.op === 'fork';
      const recorded = canRecover ? outbox.get(request.requestId) : null;
      const canEditVisualDraft = error instanceof BbChatError && recorded?.phase === 'reserved'
        && (error.code === 'BB_VISUAL_UNAVAILABLE' || error.code === 'BB_VISUAL_TEXT_UNAVAILABLE');
      const retainRequestId = recorded && !canEditVisualDraft ? true : undefined;
      if (error instanceof BbChatError) { return { kind: 'error', code: error.code, message: error.message, retainRequestId }; }
      return { kind: 'error', code: 'BB_CHAT_FAILED', message: 'The chat engine could not complete the action. Your draft is still here.', retainRequestId };
    }
  }
  return {
    dispatch: (request: BbChatRequest) => dispatch(request),
    snapshotForContent: (request: BbChatRequest) => request.op === 'snapshot' ? dispatch(request, true)
      : Promise.resolve<BbChatResponse>({ kind: 'error', code: 'BB_CONTENT_UNAVAILABLE', message: 'This chat action needs a timeline.' }),
  };
}
