import { createHash } from 'node:crypto';
import { chmodSync } from 'node:fs';
import { join } from 'node:path';
import type { BbChatCursor, BbChatMessage, BbChatSend, BbPreviewRequest, BbSourcePreview } from '../../frontend/src/api/bbChat';
import { planChangeNote } from '../../frontend/src/api/bbPlan';
import { mergeBbChatMessages } from '../../frontend/src/kb/api/bbChatClient';
import type { KbCitation, KbMessagePart, KbMessageInput, KbOpenContext, KbStudyPart } from '../../frontend/src/api/kb/types.gen';
import { BbBackendError } from './backend';
import type { BbBackend } from './backend';
import type { ObserveChat } from './chatActivity';
import type { BbLibraryReply, BbSession } from './bootstrap';
import { privateBbText } from '../bbRuntimePolicy';
import type { BbChatBinding, BbChatBindings, BbChatTuple } from './chatBindings';
import { boundPendingSends, pendingNativeSends } from './chatGrantRecovery';
import { openBbChatOutbox } from './chatOutbox';
import { earlierCursor, readBbChatPage, readTurnOutcomes } from './chatPages';
import { conversationChain, historicalId, shareableMessageText } from './chatContinuation';
import { hasBbChatSdk } from './chatSdk';
import { BbChatError, createBbChatService } from './chatService';
import type { BbChatServiceOptions } from './chatService';
import { splitCompactions } from './chatCompaction';
import { projectChatRows } from './chatTimeline';
import { applyChatReceipts, readChatReceipts } from './chatReceipts';
import { availableTokens } from './chatWatch';
import { createAnswerCache } from './chatAnswers';
import type { BbSourceRef } from './chatTimeline';
import { hasLiveSkazMcpGrant, keepSkazMcpInstructions, removeSkazMcpGrant, skazMcpGrantChange, skazMcpInstructions, writeSkazMcpGrant } from './grants';
import type { SkazMcpGrant } from './grants';

interface ProductChatOptions {
  observe?: ObserveChat;
  getRouteProviderId?: BbChatServiceOptions['getRouteProviderId'];
  beforePrompt?: BbChatServiceOptions['beforePrompt'];
  warn?: (message: string) => void;
  bootstrap: { getSession(): BbSession | undefined; onSessionChanged?(listener: () => void): () => void };
  backend: BbBackend;
  journalPath: string;
}

interface ChatActivation {
  binding: BbChatBinding;
  activation_id: string;
  port: number;
  url: string;
  expires_at_ms: number;
  grant: string;
  dispatch_key: string;
  humanizer_enabled: boolean;
  instructions?: string;
}

const BASE = '/kb/internal/bb';
function tuple({ chat_id, thread_id, project_id, host_id, provider_id }: BbChatTuple): BbChatTuple {
  return { chat_id, thread_id, project_id, host_id, provider_id };
}

function checkTuple(expected: BbChatTuple, actual: BbChatTuple) {
  if (expected.chat_id !== actual.chat_id || expected.thread_id !== actual.thread_id || expected.project_id !== actual.project_id
    || expected.host_id !== actual.host_id || expected.provider_id !== actual.provider_id) {
    throw new BbChatError('BB_CHAT_MISMATCH', 'The chat engine reported a different chat.');
  }
}

function verifiedGrant(binding: BbChatBinding, activation: ChatActivation, expectedPort?: number): SkazMcpGrant {
  checkTuple(binding, activation.binding);
  if (activation.binding.library_id !== binding.library_id || activation.binding.archived_at_ms !== null
    || activation.binding.scope_revision !== binding.scope_revision || activation.binding.continuation_leaf_id
    || (expectedPort !== undefined && activation.port !== expectedPort)
    || activation.url !== `http://127.0.0.1:${activation.port}/kb/mcp/bb/${binding.thread_id}`
    || typeof activation.humanizer_enabled !== 'boolean'
    || (activation.instructions !== undefined
      && (typeof activation.instructions !== 'string' || activation.instructions.length > 32_768))) {
    throw new BbChatError('BB_CHAT_UNAVAILABLE', 'This chat could not confirm access to the current library.');
  }
  const grant: SkazMcpGrant = {
    threadId: binding.thread_id, projectId: binding.project_id, hostId: binding.host_id, providerId: binding.provider_id,
    port: activation.port, expiresAtMs: activation.expires_at_ms, grant: activation.grant, dispatchKey: activation.dispatch_key,
    humanizerEnabled: activation.humanizer_enabled,
  };
  if (activation.instructions !== undefined) { grant.instructions = activation.instructions; }
  return grant;
}

export function createProductBbChatService(options: ProductChatOptions) {
  const { bootstrap, backend, journalPath } = options;
  const ledger = openBbChatOutbox(journalPath);
  if (journalPath !== ':memory:') { chmodSync(journalPath, 0o600); }
  const presentations = createAnswerCache(() => bootstrap.getSession());
  const unsubscribeAnswers = bootstrap.onSessionChanged?.(presentations.clear);
  const authorizing = new Map<string, Promise<void | 'skipped'>>();
  const requireSession = () => {
    const session = bootstrap.getSession();
    if (!session) { throw new BbChatError('BB_NOT_READY', 'The chat engine is still starting.'); }
    return session;
  };
  const stopping = new AbortController();
  const preparing = new Set<Promise<void>>();
  async function verifyDispatch<T>(body: unknown) {
    try { return await backend.request<T>('POST', `${BASE}/check-dispatch`, body); }
    catch (error) {
      if (error instanceof BbBackendError && error.code === 'BB_ACCOUNT_CHANGED') {
        throw new BbChatError(error.code, 'The account changed. Check the selected connection, remove this message from the queue and send it again.');
      }
      if (error instanceof BbBackendError && error.code === 'BB_SCOPE_CHANGED') {
        throw new BbChatError(error.code, 'Access to this chat changed. Review your sources before sending again.');
      }
      if (error instanceof BbBackendError && error.code === 'BB_SOURCES_CHANGED') {
        throw new BbChatError(error.code, 'A source changed or was removed. Review the question before sending again.');
      }
      if (error instanceof BbBackendError && (error.code === 'BB_ME_CHANGED' || error.code === 'BB_RECOMPOSE_REQUIRED')) {
        throw new BbChatError(error.code, 'Your memory settings changed. Review this question and send it again.');
      }
      throw error;
    }
  }
  const dispatchActivation = (
    binding: BbChatBinding, requestId: string, signal: AbortSignal, messageId?: string, replaceActive?: boolean,
  ) => backend.request<ChatActivation>(
    'POST', `${BASE}/activate`, { ...tuple(binding), request_id: requestId, expected_scope_revision: binding.scope_revision,
      dispatch_message_id: messageId, ...(replaceActive && { replace_active: true }) }, signal,
  );

  async function activate(binding: BbChatBinding, signal: AbortSignal, guardRunning?: () => boolean): Promise<ChatActivation> {
    signal.throwIfAborted();
    const requestId = ledger.activationRequest(binding.chat_id);
    try { return await dispatchActivation(binding, requestId, signal); }
    catch (error) {
      if (!(error instanceof BbBackendError) || (error.code !== 'BB_ACTIVATION_STALE' && error.code !== 'BB_ACTIVATION_ACTIVE')) {
        throw error;
      }
      if (guardRunning?.()) {
        throw new BbChatError('BB_ACCESS_CHANGED', 'The chat’s library access changed. Stop the agent before retrying.');
      }
      signal.throwIfAborted();
      return dispatchActivation(
        binding, ledger.rotateActivationRequest(binding.chat_id, requestId), signal,
        undefined, error.code === 'BB_ACTIVATION_ACTIVE',
      );
    }
  }

  async function stageRuntimeGrants(dataDir: string, signal: AbortSignal, currentBackend: () => { port: number } | undefined) {
    signal.throwIfAborted();
    const native = pendingNativeSends(dataDir, ledger.releasedCandidates());
    if (!native.length) { return; }
    const backendHandle = currentBackend();
    if (!backendHandle) { throw new BbChatError('BB_NOT_READY', 'The library is still starting.'); }
    const library = await backend.request<BbLibraryReply>('GET', '/kb/library', undefined, signal);
    if (library.state !== 'ready' || !library.library_id) { return; }
    const hostId = privateBbText(join(dataDir, 'host-id'))?.trim();
    if (!hostId || !/^host_[A-Za-z0-9_-]{1,128}$/u.test(hostId)) {
      throw new BbChatError('BB_NOT_READY', 'The previous chat workspace could not be confirmed.');
    }
    const { bindings } = await backend.request<{ bindings: Array<BbChatBinding> }>('GET', `${BASE}/bindings`, undefined, signal);
    const current = boundPendingSends(native, bindings, library.library_id, hostId);
    const grants: Array<SkazMcpGrant> = [];
    for (const binding of current) {
      if (binding.continuation_leaf_id) { continue; }
      signal.throwIfAborted();
      if (currentBackend() !== backendHandle) { throw new BbChatError('BB_NOT_READY', 'The library service restarted.'); }
      grants.push(verifiedGrant(binding, await activate(binding, signal), backendHandle.port));
    }
    if (!grants.length) { return; }
    const confirmed = await backend.request<BbLibraryReply>('GET', '/kb/library', undefined, signal);
    signal.throwIfAborted();
    if (currentBackend() !== backendHandle || confirmed.state !== 'ready' || confirmed.library_id !== library.library_id) {
      throw new BbChatError('BB_LIBRARY_CHANGED', 'The library changed while restoring its queue.');
    }
    for (const grant of grants) { writeSkazMcpGrant(dataDir, grant); }
  }

  function prepareRuntimeGrants(dataDir: string, signal: AbortSignal, currentBackend: () => { port: number } | undefined) {
    const operation = stageRuntimeGrants(dataDir, AbortSignal.any([signal, stopping.signal]), currentBackend)
      .finally(() => preparing.delete(operation));
    preparing.add(operation);
    return operation;
  }

  async function installGrant(binding: BbChatBinding, renewal = false): Promise<void | 'skipped'> {
    const session = requireSession();
    if (session.hostId !== binding.host_id || session.projectId !== binding.project_id || session.libraryId !== binding.library_id) {
      throw new BbChatError('BB_CHAT_UNAVAILABLE', 'This chat belongs to a different library or workspace.');
    }
    const readThread = async () => {
      const thread = await session.client.threads.get({ threadId: binding.thread_id });
      if (session !== bootstrap.getSession() || thread.id !== binding.thread_id || thread.projectId !== binding.project_id
        || thread.providerId !== binding.provider_id) {
        throw new BbChatError('BB_CHAT_MISMATCH', 'The chat engine reported a different chat.');
      }
      return thread;
    };
    const thread = await readThread();
    if (renewal && (thread.status !== 'idle' || ('hasPendingInteraction' in thread && thread.hasPendingInteraction)
      || hasLiveSkazMcpGrant(session.dataDir, binding.thread_id))) {return 'skipped';}
    const providerRunning = ['active', 'running', 'starting', 'stopping'].includes(thread.status);
    const activation = await activate(
      binding, stopping.signal,
      () => providerRunning && hasLiveSkazMcpGrant(session.dataDir, binding.thread_id),
    );
    if (session !== bootstrap.getSession()) {
      throw new BbChatError('BB_CHAT_UNAVAILABLE', 'This chat could not confirm access to the current library.');
    }
    const nextGrant = verifiedGrant(binding, activation);
    const change = skazMcpGrantChange(session.dataDir, nextGrant);
    if (change === 'none') {
      writeSkazMcpGrant(session.dataDir, nextGrant);
      return;
    }
    if (providerRunning && change === 'instructions') {
      // Only SKAZ's session rules changed: never block the user's message for that. The running session
      // keeps its rules; the next send to an idle session restarts it with the new ones.
      if (session !== bootstrap.getSession()) {
        throw new BbChatError('BB_CHAT_UNAVAILABLE', 'This chat could not confirm access to the current library.');
      }
      writeSkazMcpGrant(session.dataDir, keepSkazMcpInstructions(session.dataDir, nextGrant));
      return;
    }
    if (providerRunning) {
      throw new BbChatError('BB_ACCESS_CHANGED', 'The chat’s library access changed. Stop the agent before retrying.');
    }
    if (thread.status === 'idle') {
      const current = await readThread();
      if (current.status !== 'idle' || ('hasPendingInteraction' in current && current.hasPendingInteraction)) {
        throw new BbChatError('BB_ACCESS_CHANGED', 'The agent started another answer. Wait before changing access.');
      }
      await session.client.threads.stop({ threadId: binding.thread_id });
    }
    if (session !== bootstrap.getSession()) {
      throw new BbChatError('BB_CHAT_UNAVAILABLE', 'This chat could not confirm access to the current library.');
    }
    writeSkazMcpGrant(session.dataDir, nextGrant);
  }

  async function selectedAnswer(binding: BbChatBinding, request: BbPreviewRequest | BbChatSend) {
    let answer: { message_id: string; text: string } | undefined;
    const selection = request.input.selection;
    const quote = request.input.quotes.find((item) => item.source === 'chat' && item.id === binding.chat_id);
    // An open test question is not a part of an answer. A quote beside it still is.
    const answerId = selection && selection.kind !== 'study' ? selection.message_id : quote?.message_id;
    if (answerId) {
      const session = requireSession();
      if (!hasBbChatSdk(session.client)) { throw new BbChatError('BB_SDK_UNAVAILABLE', 'The chat engine is unavailable.'); }
      const { threads } = session.client;
      const prior = answerId.startsWith('bb-history:');
      const candidates = prior ? (await conversationChain(binding, id => bindings.find(id))).slice(0,-1).reverse() : [binding];
      for (const source of candidates) {
        if (session !== bootstrap.getSession()) { throw new BbChatError('BB_LIBRARY_CHANGED', 'The active library changed.'); }
        const threadId = source.thread_id;
        const thread = await threads.get({ threadId });
        if (thread.id !== threadId || thread.projectId !== source.project_id || thread.providerId !== source.provider_id
          || source.archived_at_ms !== null || thread.visibility === 'hidden' || typeof thread.archivedAt === 'number') {
          throw new BbChatError('BB_CHAT_MISMATCH', 'The chat engine reported a different chat.');
        }
        let cursor: BbChatCursor | undefined;
        let collected: BbChatMessage | undefined;
        const visited = new Set<string>();
        for (let page = 0; page < 25; page += 1) {
          if (cursor) { visited.add(JSON.stringify(cursor)); }
          const timeline = await readBbChatPage(threads, threadId, cursor);
          const [outcome, receipts] = await Promise.all([
            readTurnOutcomes(threads, threadId, timeline),
            readChatReceipts(threads, threadId, timeline, new Map(), !!cursor),
          ]);
          const completed = new Set([...outcome].flatMap(([id, state]) => state === 'done' ? [id] : []));
          const messages = await projectChatRows(timeline.rows, {
            engine: null, model: null, live: false, threadId, beforePartialTurnId: timeline.beforePartialTurnId,
            completedAnswerTurns: completed, turnOutcomes: outcome, inputBoundaries: receipts.boundaries, preserveSourceTokens: true, resolveSources: async () => [],
          });
          await applyChatReceipts(receipts,messages,source,bindings,()=>{
            if (session !== bootstrap.getSession()) {throw new BbChatError('BB_LIBRARY_CHANGED','The active library changed.');}
          },false,true);
          const match = messages.find(item => item.role === 'assistant' && item.state === 'done' && (prior
            ? historicalId(source.chat_id, item.id) === answerId
              || item.bbAssistant?.fragments.some(({ id }) => historicalId(source.chat_id, id) === answerId)
            : item.id === (collected?.id ?? answerId) || item.bbAssistant?.fragments.some(({ id }) => id === answerId)));
          if (match) { collected = collected ? mergeBbChatMessages([match], [collected])[0] : match; }
          const older = timeline.timelinePage.olderCursor;
          const reachedStart = collected && (!collected.bbAssistant?.beforePartial || (!match && timeline.rows.length > 0) || !older);
          if (collected && reachedStart) {
            // Paper renders each saved fragment separately. Keep its citations from
            // attaching to words before an intervening tool call or native row.
            const separator = selection?.kind === 'text' ? '\n\n' : '\n';
            const text = collected.parts.flatMap((part) => part.type === 'text' ? [part.text] : []).join(separator);
            if (text) { answer = { message_id: answerId, text }; }
            break;
          }
          if (!older || (cursor && !earlierCursor(cursor, older, visited))) { break; }
          cursor = older;
        }
        if (session !== bootstrap.getSession()) { throw new BbChatError('BB_LIBRARY_CHANGED', 'The active library changed.'); }
        if (answer) { break; }
      }
      if (!answer) { throw new BbChatError('BB_SELECTION_UNAVAILABLE', 'The selected answer is unavailable. Your draft is still here.'); }
    }
    return answer;
  }
  interface StoredInputs {
    inputs: Record<string, KbMessageInput>; withheld?: Array<string>; changed?: Array<string>; contexts?: Record<string, KbOpenContext>; study_ids?: Record<string, Array<string>>;
    files?: Record<string, Array<{id: string; name: string}>>;
  }
  const readInputs = (binding: BbChatBinding, ids: Array<string>) =>
    backend.request<StoredInputs>('POST', `${BASE}/turn-inputs`, { ...tuple(binding), request_ids: ids });
  const completed = new Map<string, Promise<void>>();
  async function contextForChats(request: BbChatSend | BbPreviewRequest, self?: BbChatBinding) {
    const ids = new Set(request.input.mentions.filter(item => item.type === 'chat' && item.id !== request.chatId).map(item => item.id));
    if (!ids.size) { return undefined; }
    const session = requireSession();
    if (!hasBbChatSdk(session.client)) { throw new BbChatError('BB_SDK_UNAVAILABLE', 'The chat engine is unavailable.'); }
    const { threads } = session.client;
    const contexts = [];
    for (const chat_id of ids) {
      const other = await bindings.find(chat_id);
      if (!other || other.archived_at_ms !== null || other.library_id !== session.libraryId || other.project_id !== session.projectId
        || other.host_id !== session.hostId || chat_id !== other.chat_id || other.thread_id === self?.thread_id) { continue; }
      const threadId = other.thread_id;
      const thread = await threads.get({ threadId }).catch(() => null);
      if (!thread || thread.id !== threadId || thread.providerId !== other.provider_id || thread.projectId !== session.projectId
        || thread.visibility === 'hidden' || typeof thread.archivedAt === 'number') { continue; }
      const page = await readBbChatPage(threads, threadId);
      const [outcomes, receipts] = await Promise.all([
        readTurnOutcomes(threads, threadId, page),
        readChatReceipts(threads, threadId, page, new Map()),
      ]);
      const ready = new Set([...outcomes].flatMap(([id, state]) => state === 'done' ? [id] : []));
      const { rows } = splitCompactions(page.rows, receipts, threadId, false);
      const publicRows = await projectChatRows(rows, { engine: null, model: null, live: false, threadId, turnOutcomes: outcomes,
        completedAnswerTurns: ready, inputBoundaries: receipts.boundaries, preserveSourceTokens: true, resolveSources: async () => [] });
      await applyChatReceipts(receipts,publicRows,other,bindings,()=>{
        if (session !== bootstrap.getSession()) {throw new BbChatError('BB_LIBRARY_CHANGED','The active library changed.');}
      },false,true);
      let truncated = !!page.timelinePage.olderCursor || publicRows.length > 8;
      const messages = publicRows.flatMap(message => {
        if (message.role === 'system' || message.state !== 'done' || message.bbAssistant?.beforePartial) { return []; }
        const body = shareableMessageText(message);
        if (!body.trim()) { return []; }
        if (body.length > 4000) { truncated = true; }
        return [{ role: message.role, message_id: message.id, text: body.slice(0, 4000).replace(/[\uD800-\uDBFF]$/u, '') }];
      }).slice(-8);
      if (messages.length) { contexts.push({ chat_id, messages, truncated }); }
      if (bootstrap.getSession() !== session) { throw new BbChatError('BB_LIBRARY_CHANGED', 'The active library changed.'); }
    }
    return contexts;
  }

  const bindings: BbChatBindings = {
    async preview(request) {
      const session = requireSession();
      const bound = request.chatId ? await bindings.find(request.chatId) : null;
      const adoption = request.chatId && !bound ? await bindings.adoption?.(request.chatId) : null;
      if (request.chatId && !bound && !adoption) {
        throw new BbChatError('BB_CHAT_UNAVAILABLE', 'Reopen this chat to preview the sources.');
      }
      if (bound && (bound.chat_id !== request.chatId || bound.host_id !== session.hostId || bound.project_id !== session.projectId
        || bound.library_id !== session.libraryId || bound.archived_at_ms !== null || bound.continuation_leaf_id)) {
        throw new BbChatError('BB_CHAT_UNAVAILABLE', 'Reopen this chat to preview the sources.');
      }
      const answer = bound ? await selectedAnswer(bound, request).catch((error: unknown) => {
        if (error instanceof BbChatError && error.code === 'BB_SELECTION_UNAVAILABLE') { return; }
        throw error;
      }) : undefined;
      const chat_context = await contextForChats(request, bound ?? undefined);
      if (session !== bootstrap.getSession()) { throw new BbChatError('BB_LIBRARY_CHANGED', 'The active library changed.'); }
      const preview = await backend.request<Omit<BbSourcePreview, 'kind'>>('POST', `${BASE}/preview`, {
        available_tokens: bound && hasBbChatSdk(session.client)
          ? availableTokens(session.client, bound.thread_id, bound.provider_id, request.model ?? bound.model) : undefined,
        chat_id: bound?.chat_id ?? (adoption ? request.chatId : undefined), input: { ...request.input, context: request.context }, chat_context, answer,
        ...(!bound && { scope: adoption?.scope ?? request.scope, search_rules: request.searchRules,
          project_id: session.projectId, host_id: session.hostId }),
      });
      const { pictures_over_limit: extra, ...result } = preview;
      return { ...result, kind: 'sources', ...(typeof extra === 'number' && Number.isSafeInteger(extra) && extra > 0 && {pictures_over_limit: extra}) };
    },
    inputs: readInputs,
    async cancelQueued(binding, requestId) {
      await backend.request('POST', `${BASE}/cancel-turn`, {...tuple(binding), request_id: requestId});
    },
    async recompose(binding, requestId) {
      const saved = await readInputs(binding, [requestId]);
      const input = saved.inputs[requestId];
      return input ? { input, context: saved.contexts?.[requestId] ?? {} } : null;
    },
    async releaseProfile(binding, requestId) {
      const released = await verifyDispatch<{text: string}>({ ...tuple(binding), request_id: requestId, release_profile: true });
      if (!released?.text) { throw new BbChatError('BB_ME_CHANGED', 'Review your memory settings before sending.'); }
      return released.text;
    },
    async checkDispatch(binding, requestId, profile, question, prepared) {
      if (profile !== undefined && question === undefined) {
        throw new BbChatError('BB_ME_CHANGED', 'Review this question before sending.');
      }
      const visible = createHash('sha256').update(question ?? '').digest('hex');
      const prefix = createHash('sha256').update(prepared ?? '').digest('hex');
      const packet = JSON.stringify([requestId.toLowerCase(), visible, prefix, profile]);
      await verifyDispatch({ ...tuple(binding), request_id: requestId,
        ...(profile !== undefined && {profile_hash: createHash('sha256').update(packet).digest('hex')}) });
    },
    async completed(binding, requestId, answerId, text) {
      const key = JSON.stringify([binding.library_id, binding.thread_id, requestId, answerId]);
      const pending = completed.get(key);
      if (pending) {return pending;}
      const confirmation = backend.request<void>('POST', `${BASE}/complete-turn`, {
        ...tuple(binding), request_id: requestId, answer_id: answerId, text: text.slice(0, 100_000),
      }).catch((error: unknown) => { completed.delete(key); throw error; });
      completed.set(key, confirmation);
      if (completed.size > 256) { const old = completed.keys().next().value; if (old) { completed.delete(old); } }
      return confirmation;
    },
    async find(chatId) {
      try {
        const row = await backend.request<BbChatBinding>('GET', `${BASE}/bindings/${chatId}`);
        presentations.observe(chatId, row);
        return row;
      }
      catch (error) {
        if (error instanceof BbBackendError && error.status === 404 && error.code === 'BB_BINDING_NOT_FOUND') { presentations.observe(chatId, null); return null; }
        throw error;
      }
    },
    async adoption(chatId) {
      try { return await backend.request('GET', `${BASE}/adoption/${chatId}`); }
      catch (error) {
        if (error instanceof BbBackendError && error.status === 404 && error.code === 'BB_ADOPTION_NOT_FOUND') { return null; }
        throw error;
      }
    },
    async list() {
      const { bindings: rows } = await backend.request<{ bindings: Array<BbChatBinding> }>('GET', `${BASE}/bindings?include_archived=true`);
      return rows;
    },
    async bind(input) {
      const binding = await backend.request<BbChatBinding>('POST', `${BASE}/bind`, input);
      checkTuple(input, binding);
      return binding;
    },
    retireGrant(binding) {
      const session = requireSession();
      if (session.hostId !== binding.host_id || session.projectId !== binding.project_id || session.libraryId !== binding.library_id) {
        throw new BbChatError('BB_LIBRARY_CHANGED', 'The active library changed.');
      }
      removeSkazMcpGrant(session.dataDir, binding.thread_id);
    },
    rules(binding) { return skazMcpInstructions(requireSession().dataDir, binding.thread_id); },
    async hasPendingDecision(binding) {
      const session = requireSession();
      let offset = 0;
      for (;;) {
        if (session !== bootstrap.getSession()) { throw new BbChatError('BB_LIBRARY_CHANGED', 'The active library changed.'); }
        const page = await backend.request<{
          interactions: Array<{ status: string; late?: boolean }>; nextOffset?: number;
        }>('GET', BASE + '/product/' + binding.chat_id + (offset ? '?offset=' + offset : ''));
        if (page.interactions.some(row => row.status === 'pending' && !row.late)) { return true; }
        // SKAZ returns open decisions before closed ones. Superseded questions
        // are historical and may occupy a page before a pending decision.
        if (!page.nextOffset || page.interactions.some(row => row.status !== 'pending' && row.status !== 'superseded')) { return false; }
        if (page.nextOffset !== offset + 100) { throw new Error('Invalid SKAZ history page.'); }
        offset = page.nextOffset;
      }
    },
    grantExpired(binding) {return !hasLiveSkazMcpGrant(requireSession().dataDir, binding.thread_id);},
    async authorize(binding, renewal) {
      const key = JSON.stringify([binding.library_id, binding.project_id, binding.host_id, binding.thread_id, binding.scope_revision]);
      const pending = authorizing.get(key);
      if (pending) {
        // A send joining a background check still needs its own grant if
        // the idle queue check did not actually authorize anything.
        if (await pending === 'skipped' && !renewal) {await bindings.authorize(binding);}
        return;
      }
      const task = installGrant(binding, renewal).finally(() => authorizing.delete(key));
      authorizing.set(key, task);
      await task;
    },
    async dispatched(binding, messageId) {
      // Only acknowledge the current grant. Never renew it or restart a provider after delivery.
      const signal = AbortSignal.any([stopping.signal, AbortSignal.timeout(1500)]);
      await dispatchActivation(binding, ledger.activationRequest(binding.chat_id), signal, messageId);
    },
    async archive(binding) {
      const session = requireSession();
      await backend.request('POST', `${BASE}/archive`, tuple(binding));
      removeSkazMcpGrant(session.dataDir, binding.thread_id);
    },
    async restore(binding) {
      await backend.request('POST', `${BASE}/restore`, tuple(binding));
    },
    async syncChat(chatId, update) {
      await backend.request('POST', `${BASE}/sync-chat`, { chat_id: chatId, ...update });
    },
    async resolveAnswerParts(binding, answers) {
      return presentations.resolve(binding, answers, (fresh, known) => backend.request(
        'POST', `${BASE}/project-answer-parts`, { ...tuple(binding), answers: fresh, ...(known && { known }) },
      ));
    },
    resolveSources(binding, refs: Array<BbSourceRef>) {
      return backend.request<Array<KbCitation>>('POST', `${BASE}/citations`, { ...tuple(binding), refs });
    },
    visibleActivity(binding, refs) {
      return backend.request<Array<number>>('POST', `${BASE}/material-activity`, { ...tuple(binding), refs });
    },
    async studyParts(binding, studyIds, titles = []) {
      const { parts } = await backend.request<{ parts: Array<KbMessagePart> }>('POST', `${BASE}/study-parts`, {
        ...tuple(binding), study_ids: studyIds, study_titles: titles,
      });
      return parts.filter((part): part is KbStudyPart => part.type === 'study');
    },
    async compose(binding, request, options) {
      const answer = await selectedAnswer(binding, request);
      const client = bootstrap.getSession()?.client;
      // A plan edit is sent separately from any accompanying user message.
      // It may steer an active turn or resume a chat after the agent stops.
      const { input } = request;
      const planEdit = !input.selection && !input.mentions.length && !input.quotes.length
        && !input.attachments.length && planChangeNote(input.text);
      try {
        const { text, question, evidence, pictures } = await backend.request<{
          text: string; question?: string; evidence?: string; pictures?: Array<string>;
        }>('POST', `${BASE}/compose`, {
          available_tokens: client && hasBbChatSdk(client)
            ? availableTokens(client, binding.thread_id, binding.provider_id, request.model ?? binding.model) : undefined,
          ...tuple(binding), request_id: request.requestId, input: { ...request.input, context: request.context }, answer,
          ...(options?.contextReset === true && {context_reset:true}),
          ...(planEdit ? { plan_change: true } : { defer_profile: true }), chat_context: await contextForChats(request, binding),
        });
        return question === undefined && evidence === undefined && !pictures?.length ? text : { text, question, evidence, pictures };
      } catch (error) {
        if (error instanceof BbBackendError && (error.code === 'BB_SOURCES_CHANGED' || error.code === 'BB_READER_CHANGED')) {
          throw new BbChatError(error.code, 'The selected material changed. Review it before sending.');
        }
        if (error instanceof BbBackendError && error.code === 'BB_VISUAL_UNAVAILABLE') {
          throw new BbChatError(error.code, 'This agent cannot see the requested visual source. Choose text-only to send the transcript.');
        }
        if (error instanceof BbBackendError && error.code === 'BB_VISUAL_TEXT_UNAVAILABLE') {
          throw new BbChatError(error.code, 'The selected source has no available transcript for this agent. Your draft is still here.');
        }
        if (error instanceof BbBackendError && error.code === 'BB_SELECTION_UNAVAILABLE' && request.input.selection?.kind === 'study') {
          throw new BbChatError(error.code, 'This chat can’t use this test. Start a new chat beside it. Your draft is still here.');
        }
        if (error instanceof BbBackendError && error.code && [
          'BB_MENTION_UNAVAILABLE', 'BB_QUOTE_UNAVAILABLE', 'BB_ATTACHMENT_UNAVAILABLE', 'BB_SELECTION_UNAVAILABLE',
          'BB_CONTEXT_LIMIT', 'BB_ME_CHANGED', 'BB_PAGE_MISSING', 'BB_PAGE_NO_TEXT', 'BB_SELECTION_LIMIT',
          'BB_REGION_NO_TEXT', 'BB_MOMENT_NO_TEXT', 'BB_FULL_TEXT_REQUIRED', 'BB_SOURCE_NO_TEXT',
          'BB_ATTACHMENT_FOCUS', 'BB_FILE_MISSING', 'BB_PICTURE_LIMIT',
        ].includes(error.code)) {
          throw new BbChatError(error.code, 'The selected context changed. Review your sources and try again. Your draft is still here.');
        }
        throw error;
      }
    },
  };
  const service = createBbChatService({ bindings, outbox: ledger, warn: options.warn, observe:options.observe,
    beforePrompt: options.beforePrompt, getRouteProviderId:options.getRouteProviderId, getSession() {
    const session = bootstrap.getSession();
    if (!session) { return undefined; }
    if (!hasBbChatSdk(session.client)) { throw new BbChatError('BB_SDK_UNAVAILABLE', 'The chat engine is unavailable.'); }
    return { ...session, client: session.client };
  } });
  const changingAccess = () => preparing.size > 0 || authorizing.size > 0 || stopping.signal.aborted;
  let checking: Promise<boolean> | undefined;
  function busy(): Promise<boolean> {
    if (changingAccess()) {return Promise.resolve(true);}
    // A stale or unreachable session is never evidence that it is safe to stop.
    checking ??= service.deliveryBusy(AbortSignal.any([stopping.signal,AbortSignal.timeout(5000)]))
      .then(pending => pending || changingAccess(), () => true)
      .finally(() => {checking = undefined;});
    return checking;
  }
  return { ...service, prepareRuntimeGrants, busy, async close() {
    stopping.abort();
    unsubscribeAnswers?.();
    presentations.clear();
    await Promise.allSettled([...preparing, ...authorizing.values()]);
    ledger.close();
  } };
}
