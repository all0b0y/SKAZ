import { createHash, randomUUID } from 'node:crypto';
import type { BbChatProvider, BbChatRequest, BbChatResponse, BbChatSend } from '../../frontend/src/api/bbChat';
import type { KbChatSummary, KbFailure } from '../../frontend/src/api/kb/types.gen';
import type { BbChatBinding, BbChatBindings } from './chatBindings';
import type { AgentPlan } from '../../frontend/src/api/bbPlan';
import { planChangeNote } from '../../frontend/src/api/bbPlan';
import { readChatPlan } from './chatPlan';
import { readBbChatPage, readTurnOutcomes } from './chatPages';
import type { ChatSendRecord, ChatSendStore } from './chatOutbox';
import type { BbChatSdk, ChatSdkPrompt, ChatSdkQueueItem, ChatSdkThread, ChatSdkTimeline } from './chatSdk';
import { isReservation, projectChatRows, timelineMessageIdentities } from './chatTimeline';
import { releasingChatInput, stoppingChat } from './chatWatch';
import { projectMaterialActivity } from './materialActivity';

const HOLD_MS = 100 * 365 * 24 * 60 * 60 * 1000;
const MAX_PLAN_CHATS = 32;
interface PlanPage { maxSeq: number; plans: Map<string, AgentPlan> }
const PERMISSION_MODE = 'accept-edits' as const;
const ENGINES = { codex: 'codex', 'acp-hermes-agent': 'hermes', 'acp-opencode': 'opencode' } as const;

export interface BbChatSession {
  client: BbChatSdk;
  hostId: string;
  projectId: string;
  libraryId: string;
  workspace: string;
}
type BoundRequest = Exclude<BbChatRequest, { op: 'list' | 'send' | 'saveAnswer' | 'saveChat' | 'export' | 'deleteArchived' }>;

export interface BbChatServiceOptions {
  warn?: (message: string) => void;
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

function hold(request: BbChatSend) {
  const input: Array<ChatSdkPrompt> = [{ type: 'text', text: reservation(request.requestId) }];
  return { input, sendAt: Date.now() + HOLD_MS, permissionMode: PERMISSION_MODE,
    model: request.model ?? undefined, reasoningLevel: request.reasoning ?? undefined };
}

export function hasReceipt(input: unknown, requestId: string): boolean {
  return Array.isArray(input) && input.some((entry: unknown) => entry !== null && typeof entry === 'object'
    && 'type' in entry && entry.type === 'text' && 'visibility' in entry && entry.visibility === 'agent-only'
    && 'text' in entry && entry.text === receipt(requestId));
}

function hiddenReservation(item: ChatSdkQueueItem): boolean {
  return isReservation(queueText(item)) || (typeof item.sendAt === 'number' && item.sendAt > Date.now() + HOLD_MS / 2);
}
const active = (thread: ChatSdkThread) => ['active', 'starting', 'stopping'].includes(thread.status);

function nativeTitle(thread: ChatSdkThread, binding: BbChatBinding) {
  return thread.title && thread.title !== pendingTitle(binding.chat_id) ? thread.title : binding.title;
}

function asSummary(thread: ChatSdkThread, binding: BbChatBinding): KbChatSummary {
  const created = new Date(thread.createdAt).toISOString();
  const updated = new Date(thread.updatedAt).toISOString();
  const scope = binding.scope;
  const title = nativeTitle(thread, binding);
  return {
    id: binding.chat_id, title, pinned: thread.pinnedAt !== null, engine: ENGINES[binding.provider_id],
    model: binding.model, effort: null, discuss_finding: binding.discuss_finding, archived: binding.archived_at_ms !== null,
    created_at: created, updated_at: updated, last_preview: '', recording_material_id: scope.kind === 'session' ? scope.material_id : binding.recording_material_id ?? null,
    folder_ids: scope.kind === 'group' ? [scope.folder_id] : [], state: active(thread) ? 'answering' : 'idle',
    unread: (thread.latestAttentionAt ?? 0) > (thread.lastReadAt ?? 0), waiting_for_user: thread.hasPendingInteraction === true,
  };
}

function queueText(item: ChatSdkQueueItem): string {
  return item.content.flatMap((part) => part.type === 'text' && part.visibility !== 'agent-only' && typeof part.text === 'string'
    ? [part.text] : []).join('\n');
}
// BB includes the owning thread in both send receipts and queue listings.
// A visible or already released row must never be replaced by a reservation.
function heldByThread(item: ChatSdkQueueItem, threadId: string): boolean {
  return 'threadId' in item && item.threadId === threadId && !!item.id && Number.isFinite(item.updatedAt)
    && typeof item.sendAt === 'number' && item.sendAt > Date.now() + HOLD_MS / 2;
}
function ownsReservation(item: ChatSdkQueueItem, threadId: string, requestId: string): boolean {
  return heldByThread(item, threadId) && item.content.length === 1 && queueText(item) === reservation(requestId);
}
async function requestedWithReceipt(threads: BbChatSdk['threads'], threadId: string, requestId: string) {
  // turn/input/accepted only carries a native clientRequestId, not the SKAZ receipt.
  const events = await threads.events.list({ threadId, order: 'desc', limit: 100, types: ['client/turn/requested'] });
  return events.some(({ type, threadId: owner, data }) => owner === threadId && type === 'client/turn/requested'
    && data !== null && typeof data === 'object' && 'input' in data && hasReceipt(data.input, requestId));
}
// Mirror BB's queue pause across reconnects. Only a new root turn started
// after a client request resumes automatic delivery. Nested tools do not.
async function pausedAfterStop(threads: BbChatSdk['threads'], threadId: string) {
  let started = false;
  let beforeSeq: number | undefined;
  for (;;) {
    const events = await threads.events.list({ threadId, order: 'desc', limit: 100, beforeSeq,
      types: ['system/thread/interrupted', 'turn/started', 'client/turn/requested'] });
    for (const event of events) {
      if (event.threadId !== threadId) { continue; }
      if (event.type === 'system/thread/interrupted') {
        const { data } = event;
        return data !== null && typeof data === 'object' && 'reason' in data && data.reason === 'manual-stop';
      }
      if (event.type === 'turn/started' && !event.parentToolCallId) { started = true; }
      if (started && event.type === 'client/turn/requested') { return false; }
    }
    const cursor = events.at(-1)?.seq;
    if (events.length < 100 || !cursor || (beforeSeq !== undefined && cursor >= beforeSeq)) { return false; }
    beforeSeq = cursor;
  }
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
  if (bound.library_id !== conn.libraryId || bound.project_id !== conn.projectId || bound.host_id !== conn.hostId) {
    fail('BB_CHAT_UNAVAILABLE', 'This chat belongs to a different library or workspace.');
  }
  if (forWrite && bound.archived_at_ms !== null) { fail('BB_CHAT_ARCHIVED', 'Restore this chat before making changes.'); }
}
function checkThread(bound: Pick<BbChatBinding, 'thread_id' | 'project_id' | 'provider_id'>, thread: ChatSdkThread): void {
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

async function retryMessage(threads: BbChatSdk['threads'], thread: ChatSdkThread, timeline: ChatSdkTimeline) {
  const failed = thread.failedTurn;
  if (!failed || failed.retryQueued || typeof failed.turnRequestId !== 'string' || !failed.turnRequestId) { return; }
  const events = await threads.events.list({ threadId: thread.id, order: 'desc', limit: 100,
    types: ['client/turn/requested', 'turn/input/accepted'], beforeSeq: timeline.maxSeq + 1 });
  const authored = new Set<number>();
  const accepted = new Set<string>();
  for (const event of events) {
    const { data, scope } = event;
    if (event.threadId !== thread.id || data === null || typeof data !== 'object') { continue; }
    if (event.type === 'client/turn/requested' && 'requestId' in data && data.requestId === failed.turnRequestId
      && typeof event.seq === 'number' && Number.isSafeInteger(event.seq)) { authored.add(event.seq); }
    if (event.type === 'turn/input/accepted' && 'clientRequestId' in data && data.clientRequestId === failed.turnRequestId
      && scope?.kind === 'turn' && typeof scope.turnId === 'string') { accepted.add(scope.turnId); }
  }
  const rows = timelineMessageIdentities(timeline.rows, thread.id).reverse();
  const question = rows.find((row) => row.role === 'user' && authored.has(row.sourceSeqStart));
  const answer = rows.find((row) => row.role === 'assistant' && row.turnId !== undefined && accepted.has(row.turnId));
  return { turnRequestId: failed.turnRequestId, messageId: (question ?? answer)?.id };
}

async function terminalForkPoint(threads: BbChatSdk['threads'], threadId: string, turnId: string,
  sourceSeqEnd: number, maxSeq: number): Promise<number> {
  const afterSeq = Math.max(0, sourceSeqEnd - 1);
  let beforeSeq = maxSeq + 1;
  for (let page = 0; page < 10; page++) {
    const events = await threads.events.list({ threadId, order: 'desc', limit: 100,
      types: ['turn/completed'], beforeSeq, afterSeq });
    const terminal = events.find((event) => event.threadId === threadId && event.type === 'turn/completed'
      && event.scope?.kind === 'turn' && event.scope.turnId === turnId);
    if (terminal) {
      const { seq, data } = terminal;
      if (typeof seq === 'number' && Number.isSafeInteger(seq) && seq >= sourceSeqEnd && seq <= maxSeq
        && data !== null && typeof data === 'object' && 'status' in data
        && (data.status === 'completed' || data.status === 'failed' || data.status === 'interrupted')) { return seq; }
      break;
    }
    const cursor = events.at(-1)?.seq;
    if (events.length < 100 || typeof cursor !== 'number' || !Number.isSafeInteger(cursor) || cursor >= beforeSeq) { break; }
    beforeSeq = cursor;
  }
  return fail('BB_FORK_POINT_UNAVAILABLE', 'The end of this turn could not be confirmed.');
}

async function forkPoint(threads: BbChatSdk['threads'], threadId: string, id: string) {
  const turnId = id.startsWith('bb-turn:') ? id.slice('bb-turn:'.length) : undefined;
  let before: { anchorSeq: number; anchorId: string } | null = null;
  for (let page = 0; page < 25; page++) {
    const timeline = await threads.timeline({ threadId, includeNestedRows: true, segmentLimit: 40,
      beforeAnchorSeq: before?.anchorSeq, beforeAnchorId: before?.anchorId });
    const matching = timelineMessageIdentities(timeline.rows, threadId).filter((row) => turnId === undefined
      ? row.nativeRowId === id
      : row.role === 'assistant' && row.turnId === turnId);
    if (matching.length > 0) {
      const end = Math.max(...matching.map((row) => row.sourceSeqEnd));
      const selectedTurn = turnId ?? matching.find((row) => row.role === 'assistant')?.turnId;
      if (end <= timeline.maxSeq) {
        return selectedTurn === undefined ? end : terminalForkPoint(threads, threadId, selectedTurn, end, timeline.maxSeq);
      }
    }
    const older = timeline.timelinePage.olderCursor;
    if (!older || (before && older.anchorSeq >= before.anchorSeq)) { break; }
    before = older;
  }
  return fail('BB_FORK_POINT_UNAVAILABLE', 'The message needed for this edit is no longer available.');
}


export function createBbChatService(options: BbChatServiceOptions) {
  const { getSession, bindings, outbox } = options;
  const plansByClient = new WeakMap<BbChatSdk, Map<string, PlanPage>>();
  const pending = new Map<string, { fingerprint: string; reply: Promise<BbChatResponse> }>();

  const writing = new Set<string>();

  async function exclusive(chatId: string, run: () => Promise<BbChatResponse>): Promise<BbChatResponse> {
    if (writing.has(chatId)) { return fail('BB_CHAT_BUSY', 'Wait for the current chat action to finish.'); }
    writing.add(chatId);
    try { return await run(); } finally { writing.delete(chatId); }
  }

  function session(): BbChatSession {
    return getSession() ?? fail('BB_NOT_READY', 'The chat engine is still starting.');
  }
  function checkCurrent(conn: BbChatSession) {
    const current = getSession();
    if (current?.client !== conn.client || current.libraryId !== conn.libraryId
      || current.projectId !== conn.projectId || current.hostId !== conn.hostId) {
      fail('BB_LIBRARY_CHANGED', 'Return to the original library to continue this chat action.');
    }
  }

  async function confirmDispatch(conn: BbChatSession, binding: BbChatBinding, messageId: string) {
    // Manual sends bypass message.dispatch. A queued or failed send must leave the active
    // answer's budget alone. Once BB confirms delivery, never offer to resend on an ACK failure.
    outbox.markSent?.(binding.chat_id, messageId);
    try {
      checkCurrent(conn);
      await bindings.dispatched(binding, messageId);
    } catch { /* The previous read limit continues to apply if the backend is unavailable. */ }
  }

  async function reserveThread(request: BbChatSend, conn: BbChatSession, row: ChatSendRecord, provider: BbChatProvider) {
    const threads = conn.client.threads;
    if (row.threadId) { return { thread: await threads.get({ threadId: row.threadId }), fresh: false }; }
    let thread: ChatSdkThread | undefined;
    if (row.phase === 'reserve') {
      checkCurrent(conn);
      row.phase = 'reserving';
      outbox.save(row);
      try {
        thread = await threads.spawn({ ...hold(request), projectId: conn.projectId, providerId: provider,
          title: pendingTitle(row.chatId), visibility: 'hidden',
          environment: { type: 'host', hostId: conn.hostId, workspace: { type: 'unmanaged', path: conn.workspace } } });
      } catch (error) { if (error instanceof BbChatError) { throw error; } }
    }
    // A missing response can only be reconciled, never retried by spawning again.
    const fresh = !!thread;
    thread ??= await reservedThread(conn, row.chatId);
    if (!thread) { return null; }
    if (!thread.id || thread.providerId !== provider || thread.projectId !== conn.projectId) {
      fail('BB_PROVIDER_MISMATCH', 'The chat engine reported a different agent.');
    }
    row.threadId = thread.id;
    outbox.save(row);
    return { thread, fresh };
  }

  async function reserveInput(request: BbChatSend, conn: BbChatSession, row: ChatSendRecord, threadId: string) {
    const threads = conn.client.threads;
    let held: ChatSdkQueueItem | undefined;
    // A new thread already holds its initial input. Only an existing chat
    // needs a separate reservation. A retry always looks up the original.
    if (row.phase === 'reserve') {
      row.phase = 'reserving';
      outbox.save(row);
      try {
        const reply = await threads.send({ ...hold(request), threadId, mode: 'queue-if-active' });
        if (reply.delivery === 'queued' && reply.queuedMessage && ownsReservation(reply.queuedMessage, threadId, row.requestId)) {
          held = reply.queuedMessage;
        }
      } catch (error) { if (error instanceof BbChatError) { throw error; } }
    }
    if (!held) {
      const queue = await threads.queuedMessages.list({ threadId });
      held = queue.find(item => ownsReservation(item, threadId, row.requestId));
      if (row.queuedId && held?.id !== row.queuedId) { return null; }
    }
    if (!held) { return null; }
    row.queuedId = held.id;
    row.phase = 'reserved';
    outbox.save(row);
    return held;
  }

  function send(request: BbChatSend, fingerprint: string): Promise<BbChatResponse> {
    const previous = outbox.get(request.requestId);
    if (previous && previous.fingerprint !== fingerprint) { fail('BB_REQUEST_IN_USE', 'This send ID belongs to a different draft.'); }
    const chatId = request.chatId ?? previous?.chatId ?? randomUUID();
    return exclusive(chatId, () => scheduleSend(request, fingerprint, chatId, previous));
  }

  async function scheduleSend(request: BbChatSend, fingerprint: string, chatId: string, previous: ChatSendRecord | null): Promise<BbChatResponse> {
    const resumed = previous ? session() : undefined;
    if (previous?.libraryId && previous.libraryId !== resumed?.libraryId) {
      fail('BB_LIBRARY_CHANGED', 'Return to the original library to continue this send.');
    }
    const acknowledged = previous?.phase === 'sent' || previous?.phase === 'queued' ? previous.phase : null;
    if (previous?.libraryId && acknowledged) { return result(previous, acknowledged); }
    const knownId = request.chatId ?? previous?.chatId;
    let bound = knownId ? await bindings.find(knownId) : null;
    const adoption = !bound && request.chatId ? await bindings.adoption?.(request.chatId) : null;
    if (!bound && !adoption && request.chatId) {bound = await bindings.find(request.chatId); }
    if (!previous && request.chatId && !bound && !adoption) { return { kind: 'legacy', chatId: request.chatId }; }
    if (previous && acknowledged) {
      if (!resumed || !bound || bound.chat_id !== previous.chatId) {
        return fail('BB_LIBRARY_CHANGED', 'Return to the original library to continue this send.');
      }
      checkBinding(bound, resumed, false);
      checkCurrent(resumed);
      previous.libraryId = resumed.libraryId;
      outbox.save(previous);
      return result(previous, acknowledged);
    }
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
    const conn = resumed ?? session();
    checkCurrent(conn);
    const threads = conn.client.threads;
    if (bound) { checkBinding(bound, conn); }
    const row: ChatSendRecord = previous ?? { requestId: request.requestId, chatId, fingerprint,
      phase: 'reserve', threadId: null, queuedId: null, libraryId: conn.libraryId };
    if (!previous) { outbox.save(row); }
    if (!row.libraryId && row.threadId) {
      const savedThread = await threads.get({ threadId: row.threadId });
      checkThread({ thread_id: row.threadId, project_id: conn.projectId, provider_id: provider }, savedThread);
      checkCurrent(conn);
      row.libraryId = conn.libraryId;
      outbox.save(row);
    }
    // Steering an existing turn should not enqueue a placeholder behind that same
    // turn. Keep the normal receipt, library checks and outbox replay protection.
    if (bound && request.mode === 'steer' && planChangeNote(request.input.text) && !row.queuedId) {
      const threadId = bound.thread_id;
      if (request.providerId && request.providerId !== bound.provider_id) { fail('BB_PROVIDER_FIXED', 'Start a new chat to use a different agent.'); }
      checkThread(bound, await threads.get({ threadId }));
      checkCurrent(conn);
      if (row.phase === 'sending') {
        if (!await requestedWithReceipt(threads, threadId, request.requestId)) {
          return result(row, 'uncertain');
        }
        row.phase = 'sent';
      } else {
        const began = performance.now();
        const prepared = await bindings.compose?.(bound, request);
        await bindings.authorize(bound);
        checkCurrent(conn);
        const input: Array<ChatSdkPrompt> = [
          { type: 'text', text: request.input.text },
          { type: 'text', text: receipt(request.requestId), visibility: 'agent-only' },
        ];
        if (prepared) { input.push({ type: 'text', text: prepared, visibility: 'agent-only' }); }
        row.threadId = threadId;
        row.phase = 'sending';
        outbox.save(row);
        try {
          releasingChatInput(conn.client, threadId, began, false);
          const delivered = await threads.send({ threadId, input, permissionMode: PERMISSION_MODE, mode: 'steer' });
          row.phase = delivered.delivery;
        } catch { return result(row, 'uncertain'); }
      }
      outbox.save(row);
      if (row.phase === 'sent') { await confirmDispatch(conn, bound, request.requestId); }
      return result(row, row.phase);
    }
    if (row.phase === 'sending' && (!row.threadId || !row.queuedId || !bound)) { return result(row, 'uncertain'); }
    if (bound) {
      if (request.providerId && request.providerId !== bound.provider_id) { fail('BB_PROVIDER_FIXED', 'Start a new chat to use a different agent.'); }
      if (row.threadId && row.threadId !== bound.thread_id) { fail('BB_CHAT_MISMATCH', 'The chat engine reported a different chat.'); }
      row.threadId = bound.thread_id;
    }
    const reserved = await reserveThread(request, conn, row, provider);
    if (!reserved || !row.threadId) { return result(row, 'uncertain'); }
    const { thread, fresh } = reserved;
    const threadId = row.threadId;
    checkThread({ thread_id: threadId, project_id: conn.projectId, provider_id: provider }, thread);
    checkCurrent(conn);
    if (!row.libraryId) {
      row.libraryId = conn.libraryId;
      outbox.save(row);
    }
    let held: ChatSdkQueueItem | undefined;
    if (row.phase === 'sending') {
      held = (await threads.queuedMessages.list({ threadId })).find(item =>
        item.id === row.queuedId && 'threadId' in item && item.threadId === threadId);
      if (held?.sendAt === null && hasReceipt(held.content, request.requestId)) {
        row.phase = 'queued';
        outbox.save(row);
        return result(row, 'queued');
      }
      if (await requestedWithReceipt(threads, threadId, request.requestId)) {
        row.phase = 'sent';
        outbox.save(row);
        if (request.mode === 'steer' && bound) { await confirmDispatch(conn, bound, request.requestId); }
        return result(row, 'sent');
      }
      // A still-held row can be released by CAS. A missing row is ambiguous until the event appears.
      if (!held) { return result(row, 'uncertain'); }
      // Both steering and a manual restart replace the placeholder before
      // sending it explicitly. Recover only our own still-held receipt.
      const preparedInput = heldByThread(held, threadId) && hasReceipt(held.content, request.requestId);
      if (!preparedInput && !ownsReservation(held, threadId, row.requestId)) { return result(row, 'uncertain'); }
      checkCurrent(conn);
    }

    // The native thread is verified. Preparing a scoped prompt depends on its
    // binding, not on the BB queue round trip. Keep both jobs inside exclusive()
    // even on failure so a retry cannot race an unfinished outbox write.
    const slot = held ?? reserveInput(request, conn, row, threadId);
    const prepare = async (existing: BbChatBinding | null) => {
      let binding = existing;
      if (!binding) {
        // Adoption consumes a visible shell. A recovered thread may only
        // match by title. Both need proof of the exact held request first.
        if ((adoption || !fresh) && !await slot) { return null; }
        checkCurrent(conn);
        const selectedScope = scope ?? fail('BB_SCOPE_REQUIRED', 'Choose what this chat can read.');
        binding = await bindings.bind({ chat_id: row.chatId, thread_id: threadId, project_id: conn.projectId, host_id: conn.hostId,
          provider_id: provider, scope: selectedScope, title: adoption?.title ?? titleFrom(request.input.text),
          model: request.model ?? undefined, search_rules: request.searchRules, expected_library_id: conn.libraryId });
        checkBinding(binding, conn);
      }
      checkThread(binding, thread);
      checkCurrent(conn);
      const began = performance.now();
      return { began, prepared: await bindings.compose?.(binding, request), binding };
    };
    const [queued, context] = await Promise.allSettled([slot, prepare(bound)]);
    if (queued.status === 'rejected') { throw queued.reason; }
    if (context.status === 'rejected') { throw context.reason; }
    const item = queued.value;
    if (!item || !context.value) { return result(row, 'uncertain'); }
    const { began, prepared, binding } = context.value;
    const target = { threadId, queuedMessageId: item.id };
    checkCurrent(conn);
    await bindings.authorize(binding);
    checkCurrent(conn);
    const input: Array<ChatSdkPrompt> = [
      { type: 'text', text: request.input.text.trim() ? request.input.text : 'Review the attached material.' },
      { type: 'text', text: receipt(request.requestId), visibility: 'agent-only' },
    ];
    if (prepared) {input.push({ type: 'text', text: prepared, visibility: 'agent-only' }); }
    if (!request.chatId || adoption || thread.title === pendingTitle(row.chatId)) {
      checkThread(binding, await threads.update({ threadId, title: binding.title, visibility: 'visible' }));
    }
    checkCurrent(conn);
    row.phase = 'sending';
    outbox.save(row);
    try {
      const steer = request.mode === 'steer';
      const resume = !steer && !fresh && await pausedAfterStop(threads, threadId);
      checkCurrent(conn);
      if (steer || resume) {
        await threads.queuedMessages.update({ ...target, expectedUpdatedAt: item.updatedAt, input });
        checkCurrent(conn);
        releasingChatInput(conn.client, threadId, began, resume);
        const delivered = await threads.queuedMessages.send({ ...target, mode: steer ? 'steer' : 'auto' });
        row.phase = delivered.delivery;
      } else {
        // BB atomically replaces the held payload and schedules a drain when its send time is cleared.
        releasingChatInput(conn.client, threadId, began, !active(thread));
        await threads.queuedMessages.update({ ...target, expectedUpdatedAt: item.updatedAt, input, sendAt: null });
        row.phase = 'queued';
      }
      outbox.save(row);
      if (row.phase === 'sent') { await confirmDispatch(conn, binding, request.requestId); }
      // Keep the accepted receipt for replay, but do not let it trigger an
      // archive in another library if the active session changed meanwhile.
      checkCurrent(conn);
      return result(row, row.phase);
    } catch (error) {
      if (error instanceof BbChatError) { throw error; }
      return result(row, 'uncertain');
    }
  }

  async function list(request: Extract<BbChatRequest, { op: 'list' }> & {limit?:number;offset?:number}): Promise<BbChatResponse> {
    const bound = await bindings.list();
    if (!bound.length) { return { kind: 'list', chats: [], boundChatIds: [] }; }
    const conn = session();
    const byThread = new Map(bound.filter((row) => row.library_id === conn.libraryId && row.project_id === conn.projectId
      && row.host_id === conn.hostId && (request.includeArchived || row.archived_at_ms === null)).map((row) => [row.thread_id, row]));
    const query = request.search?.trim() ?? '';
    const titleQuery = query.toLocaleLowerCase();
    const threads = conn.client.threads;
    const matches = new Map<string, KbChatSummary>();
    function add(thread: ChatSdkThread, nativeMatch: boolean) {
      const row = byThread.get(thread.id);
      if (!row || thread.visibility === 'hidden') { return; }
      checkThread(row, thread);
      const summary = asSummary(thread, row);
      if (nativeMatch || summary.title.toLocaleLowerCase().includes(titleQuery)) { matches.set(thread.id, summary); }
    }
    if (query.length >= 2 && byThread.size > 0) {
      const result = await threads.search({ query, limitPerGroup: 100 });
      for (const match of [...result.active.results, ...result.archived.results]) { add(match.thread, true); }
    }
    // BB orders the project list by recency. Apply ownership before counting
    // offsets so hidden or foreign threads cannot leak into a page.
    if (!query && request.limit) {
      const start = request.offset ?? 0;
      let offset = 0;
      const size = Math.min(100, request.limit + 1);
      while (matches.size < byThread.size && matches.size <= start+request.limit) {
        const page = await threads.list({ projectId:conn.projectId, includeHidden:true, limit:size, offset });
        checkCurrent(conn);
        const count = matches.size;
        for (const thread of page) { add(thread,false); }
        offset += page.length;
        if (page.length<size || (count===matches.size && offset>byThread.size+10_000)) {break;}
      }
      const result = {kind:'list' as const,chats:[...matches.values()].slice(start,start+request.limit),
        total:matches.size, boundChatIds:bound.map(row=>row.chat_id)};
      return result;
    }
    // The native full-text search is global and capped. Check the owned titles independently.
    const ids = [...byThread.keys()].filter((id) => !matches.has(id));
    for (let i = 0; i < ids.length; i += 100) {
      const page = await threads.list({ projectId: conn.projectId, includeHidden: true, limit: 100, threadIds: ids.slice(i, i + 100) });
      for (const thread of page) { add(thread, false); }
    }
    checkCurrent(conn);
    const chats = [...matches.values()];
    if (request.limit) {
      const offset=request.offset ?? 0;
      const result = {kind:'list' as const,chats:chats.slice(offset,offset+request.limit),
        total:chats.length,boundChatIds:bound.map(row=>row.chat_id)};
      return result;
    }
    return { kind: 'list', chats, boundChatIds: bound.map(({ chat_id }) => chat_id) };
  }

  async function snapshot(request: Extract<BbChatRequest, { op: 'snapshot' }>, row: BbChatBinding, conn: BbChatSession, raw = false): Promise<BbChatResponse> {
    const threads = conn.client.threads;
    const threadId = row.thread_id;
    // The binding has already been authorized. None of the parallel reads is
    // projected or returned before verifying the native thread against it.
    const [thread, timeline, execution] = await Promise.all([
      threads.get({ threadId }),
      readBbChatPage(threads, threadId, request.before),
      request.before ? undefined : threads.defaultExecutionOptions({ threadId }).catch(() => null),
    ]);
    checkThread(row, thread);
    const summary = asSummary(thread, row);
    if (execution) {
      summary.model = execution.model;
      summary.effort = execution.reasoningLevel;
    }
    const latest = !raw && !request.before && row.archived_at_ms === null;
    const key = JSON.stringify([conn.hostId, conn.projectId, conn.libraryId, row.chat_id, threadId]);
    const cached = plansByClient.get(conn.client) ?? new Map<string, PlanPage>();
    if (latest) { plansByClient.set(conn.client, cached); }
    const history = new Map(latest ? cached.get(key)?.plans : undefined);
    const failures = new Map<string, KbFailure>();
    const [outcomes, plan, retry, interactions] = await Promise.all([
      raw || !active(thread) ? readTurnOutcomes(threads, threadId, timeline, failures).catch((error: unknown) => {
        if (raw) { throw error; }
        return undefined;
      }) : undefined,
      !raw ? readChatPlan(threads, threadId, timeline, summary.engine, latest && active(thread), history, options.warn) : undefined,
      latest ? retryMessage(threads, thread, timeline) : undefined,
      !request.before && summary.state === 'answering' && thread.hasPendingInteraction === undefined
        ? threads.interactions?.list({ threadId }).catch(() => []) : undefined,
    ]);
    if (interactions) { summary.waiting_for_user = interactions.some(({ status }) => status === 'pending'); }
    if (latest && timeline.maxSeq >= (cached.get(key)?.maxSeq ?? 0)) {
      cached.delete(key);
      if (history.size) { cached.set(key, { maxSeq: timeline.maxSeq, plans: history }); }
      if (cached.size > MAX_PLAN_CHATS) {
        const first = cached.keys().next().value;
        if (first) { cached.delete(first); }
      }
    }
    const completedAnswerTurns = raw ? new Set([...(outcomes ?? [])].flatMap(([id, state]) => state === 'done' ? [id] : [])) : undefined;
    const messages = await projectChatRows(timeline.rows, { engine: summary.engine, model: summary.model,
      warn: options.warn, failures,
      threadId, completedAnswerTurns, turnOutcomes: outcomes, beforePartialTurnId: timeline.beforePartialTurnId,
      live: !raw && summary.state === 'answering' && request.before === undefined,
      resolveSources: (refs) => raw ? Promise.resolve([]) : bindings.resolveSources(row, refs),
      resolveAnswerParts: raw || !bindings.resolveAnswerParts ? undefined
        : (answers) => bindings.resolveAnswerParts?.(row, answers) ?? Promise.resolve([]),
    });
    for (const { bbAssistant } of messages) {
      const own = bbAssistant && history.get(bbAssistant.turnId);
      if (bbAssistant && own) { bbAssistant.plan = own; }
    }
    if (!raw && bindings.visibleActivity) {
      // Activity metadata is optional. A failed lookup must not block the answer.
      await projectMaterialActivity(threads, threadId, timeline.maxSeq, messages,
        (refs) => bindings.visibleActivity?.(row, refs) ?? Promise.resolve([]),
        bindings.studyParts ? (ids, titles) => bindings.studyParts?.(row, ids, titles) ?? Promise.resolve([]) : undefined)
        .catch(() => undefined);
    }
    if (!raw && outbox.hasPending?.(row.chat_id) && !active(thread)) {
      const queued = await threads.queuedMessages.list({ threadId }).catch(() => null);
      if (queued) {
        outbox.retireMissing?.(row.chat_id, new Set(queued.map((item) => item.id)));
      }
    }
    const last = messages.filter((message) => message.role !== 'system' && message.parts.some((part) => part.type === 'text')).at(-1);
    const text = last?.parts.find((part) => part.type === 'text');
    if (text?.type === 'text') { summary.last_preview = text.text.slice(0, 180); }
    return { kind: 'snapshot', source: 'bb', archived: row.archived_at_ms !== null, older: timeline.timelinePage.olderCursor,
      retryMessageId: retry?.messageId,
      chat: { ...summary, messages, cursor: timeline.maxSeq, ...(latest && plan && { plan }) } };
  }

  async function fork(request: Extract<BbChatRequest, { op: 'fork' }>, conn: BbChatSession, bound: BbChatBinding): Promise<BbChatResponse> {
    if (bound.scope.kind === 'finding') {
      return fail('BB_FINDING_BRANCH_UNAVAILABLE', 'Start another discussion from this finding to continue.');
    }
    const fingerprint = createHash('sha256').update(JSON.stringify(request)).digest('hex');
    const existing = outbox.get(request.requestId);
    if (existing && existing.fingerprint !== fingerprint) { fail('BB_REQUEST_IN_USE', 'This send ID belongs to a different action.'); }
    if (existing?.libraryId && existing.libraryId !== conn.libraryId) {
      return fail('BB_LIBRARY_CHANGED', 'The active library changed. Reopen the conversation before editing.');
    }
    const row = existing ?? { requestId: request.requestId, chatId: randomUUID(), fingerprint,
      phase: 'reserving', threadId: null, queuedId: null, libraryId: conn.libraryId };
    if (existing?.phase === 'sent') { return { kind: 'forked', chatId: row.chatId }; }
    const source = await conn.client.threads.get({ threadId: bound.thread_id });
    checkCurrent(conn);
    checkThread(bound, source);
    if (active(source)) { return fail('BB_CHAT_BUSY', 'Wait for the current turn before editing.'); }
    if (!existing) {
      const sourceSeqEnd = request.messageId === undefined ? undefined
        : await forkPoint(conn.client.threads, bound.thread_id, request.messageId);
      checkCurrent(conn);
      outbox.save(row);
      try {
        const created = await conn.client.threads.fork({ sourceThreadId: bound.thread_id, sourceSeqEnd,
          visibility: 'hidden', title: pendingTitle(row.chatId), permissionMode: PERMISSION_MODE });
        row.threadId = created.id;
        outbox.save(row);
      } catch { /* Recover from a lost response by locating the hidden draft. */ }
      checkCurrent(conn);
    }
    const thread = row.threadId ? await conn.client.threads.get({ threadId: row.threadId }) : await reservedThread(conn, row.chatId);
    checkCurrent(conn);
    if (!thread) { return fail('BB_FORK_UNCERTAIN', 'The agent did not confirm the edited chat.'); }
    if (thread.id === bound.thread_id || (row.threadId && thread.id !== row.threadId)
        || thread.projectId !== conn.projectId || thread.providerId !== bound.provider_id) {
      return fail('BB_CHAT_MISMATCH', 'The chat engine reported a different chat.');
    }
    // A rename only updates the native title. Keep that display name on the
    // new chat without changing the source or a historical binding.
    const title = nativeTitle(source, bound).replace(/^(?:Branch of )+/u, '') || 'Chat';
    const copy = await bindings.bind({ chat_id: row.chatId, thread_id: thread.id, project_id: conn.projectId,
      host_id: conn.hostId, provider_id: bound.provider_id, scope: bound.scope, title,
      parent_chat_id: bound.chat_id, expected_parent_scope_revision: bound.scope_revision, expected_library_id: bound.library_id });
    checkCurrent(conn);
    if (copy.chat_id !== row.chatId) { return fail('BB_CHAT_MISMATCH', 'The chat engine reported a different chat.'); }
    checkBinding(copy, conn);
    checkThread(copy, thread);
    checkThread(copy, await conn.client.threads.update({ threadId: thread.id, title: copy.title, visibility: 'visible' }));
    checkCurrent(conn);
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
    if (request.op === 'fork') {
      const fingerprint = createHash('sha256').update(JSON.stringify(request)).digest('hex');
      return sameRequest(request.requestId, fingerprint, () => exclusive(request.chatId, () => handleBound(request, raw)));
    }
    if (request.op === 'archive' || request.op === 'restore' || request.op === 'queueSend' || request.op === 'queueDelete') {
      return exclusive(request.chatId, () => handleBound(request, raw));
    }
    return handleBound(request, raw);
  }

  async function handleBound(request: BoundRequest, raw: boolean): Promise<BbChatResponse> {
    const row = await bindings.find(request.chatId);
    if (!row) {
      if (request.op === 'configure') {
        const adoption = await bindings.adoption?.(request.chatId);
        if (adoption) {
          await bindings.syncChat?.(request.chatId, {
            configure: true, model: request.model ?? null, reasoning: request.reasoning ?? null,
          });
          return { kind: 'done' };
        }
      }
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
    if (request.op === 'fork') {
      checkCurrent(conn);
      return fork(request, conn, row);
    }
    switch (request.op) {
      case 'stop': {
        const finish = stoppingChat(conn.client, threadId, row.provider_id);
        try {
          const stopped = await threads.stop({ threadId });
          finish?.(stopped?.status);
        } catch (error) { finish?.(); throw error; }
        break;
      }
      case 'retry': {
        const thread = await threads.get({ threadId });
        checkThread(row, thread);
        const timeline = await threads.timeline({ threadId, includeNestedRows: true, segmentLimit: 40 });
        const target = await retryMessage(threads, thread, timeline);
        if (!target || target.messageId !== request.messageId) {
          return fail('BB_RETRY_UNAVAILABLE', 'Only the current failed message can be retried.');
        }
        await bindings.authorize(row);
        await threads.retry({ threadId, turnRequestId: target.turnRequestId });
        break;
      }
      case 'archive':
        if (row.archived_at_ms === null) {
          const thread = await threads.get({ threadId });
          checkThread(row, thread);
          if (active(thread) || (await threads.queuedMessages.list({ threadId })).some((entry) => !hiddenReservation(entry))) {
            fail('BB_CHAT_BUSY', 'Stop the agent and clear pending messages before archiving this chat.');
          }
          checkCurrent(conn);
          await bindings.archive(row);
        }
        break;
      case 'restore':
        if (row.archived_at_ms !== null) {
          const thread = await threads.get({ threadId });
          checkThread(row, thread);
          checkCurrent(conn);
          if (typeof thread.archivedAt === 'number') {
            if (!threads.unarchive) { return fail('BB_RESTORE_UNAVAILABLE', 'The chat engine cannot restore the archive.'); }
            await threads.unarchive({ threadId });
          }
        }
        checkCurrent(conn);
        await bindings.restore(row);
        break;
      case 'markRead': await threads.markRead({ threadId }); break;
      case 'configure':
        await threads.update({ threadId, model: request.model, reasoningLevel: request.reasoning });
        await bindings.syncChat?.(row.chat_id, {
          configure: true, model: request.model ?? null, reasoning: request.reasoning ?? null,
        });
        break;
      case 'rename':
        await threads.update({ threadId, title: request.title });
        await bindings.syncChat?.(row.chat_id, { title: request.title });
        break;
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
        if (request.op === 'queueDelete') {
          await threads.queuedMessages.delete(target);
          break;
        }
        // BB's explicit Send now deliberately bypasses message.dispatch. Use the same
        // receipt on retries, even if the original release reply was lost.
        const receiptId = item.content.find((part) => part.type === 'text' && part.visibility === 'agent-only'
          && part.text?.startsWith('SKAZ transport receipt '))?.text?.slice('SKAZ transport receipt '.length);
        await bindings.authorize(row);
        checkCurrent(conn);
        const reply = await threads.queuedMessages.send({ ...target, mode: 'auto' });
        if (reply.delivery === 'sent') {
          await confirmDispatch(conn, row, receiptId ?? createHash('sha256').update(item.id).digest('hex'));
        }
        return { kind: 'done', delivery: reply.delivery };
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
