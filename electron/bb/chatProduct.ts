import { chmodSync } from 'node:fs';
import { join } from 'node:path';
import type { BbChatCursor, BbChatMessage } from '../../frontend/src/api/bbChat';
import { planChangeNote } from '../../frontend/src/api/bbPlan';
import { mergeBbChatMessages } from '../../frontend/src/kb/api/bbChatClient';
import type { KbCitation, KbMessagePart, KbStudyPart } from '../../frontend/src/api/kb/types.gen';
import { BbBackendError } from './backend';
import type { BbBackend } from './backend';
import type { BbLibraryReply, BbSession } from './bootstrap';
import { privateBbText } from '../bbRuntimePolicy';
import type { BbChatBinding, BbChatBindings, BbChatTuple } from './chatBindings';
import { boundPendingSends, pendingNativeSends } from './chatGrantRecovery';
import { openBbChatOutbox } from './chatOutbox';
import { earlierCursor, readBbChatPage, readTurnOutcomes } from './chatPages';
import { hasBbChatSdk } from './chatSdk';
import { BbChatError, createBbChatService } from './chatService';
import { projectChatRows } from './chatTimeline';
import type { BbAnswerPresentation, BbSourceRef } from './chatTimeline';
import { hasLiveSkazMcpGrant, keepSkazMcpInstructions, removeSkazMcpGrant, skazMcpGrantChange, writeSkazMcpGrant } from './grants';
import type { SkazMcpGrant } from './grants';

interface ProductChatOptions {
  warn?: (message: string) => void;
  bootstrap: { getSession(): BbSession | undefined };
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
  const authorizing = new Map<string, Promise<void>>();
  const requireSession = () => {
    const session = bootstrap.getSession();
    if (!session) { throw new BbChatError('BB_NOT_READY', 'The chat engine is still starting.'); }
    return session;
  };
  const stopping = new AbortController();
  const preparing = new Set<Promise<void>>();
  const dispatchActivation = (
    binding: BbChatBinding, requestId: string, signal: AbortSignal, messageId?: string, replaceActive?: boolean,
  ) => backend.request<ChatActivation>(
    'POST', `${BASE}/activate`, { ...tuple(binding), request_id: requestId, expected_scope_revision: binding.scope_revision,
      dispatch_message_id: messageId, ...(replaceActive ? { replace_active: true } : {}) }, signal,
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

  async function installGrant(binding: BbChatBinding): Promise<void> {
    const session = requireSession();
    if (session.hostId !== binding.host_id || session.projectId !== binding.project_id || session.libraryId !== binding.library_id) {
      throw new BbChatError('BB_CHAT_UNAVAILABLE', 'This chat belongs to a different library or workspace.');
    }
    const thread = await session.client.threads.get({ threadId: binding.thread_id });
    const providerRunning = thread.status === 'active' || thread.status === 'starting' || thread.status === 'stopping';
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
    if (thread.status === 'idle') { await session.client.threads.stop({ threadId: binding.thread_id }); }
    if (session !== bootstrap.getSession()) {
      throw new BbChatError('BB_CHAT_UNAVAILABLE', 'This chat could not confirm access to the current library.');
    }
    writeSkazMcpGrant(session.dataDir, nextGrant);
  }

  const bindings: BbChatBindings = {
    async find(chatId) {
      try { return await backend.request('GET', `${BASE}/bindings/${chatId}`); }
      catch (error) {
        if (error instanceof BbBackendError && error.status === 404 && error.code === 'BB_BINDING_NOT_FOUND') { return null; }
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
    authorize(binding) {
      const pending = authorizing.get(binding.thread_id);
      if (pending) { return pending; }
      const task = installGrant(binding).finally(() => authorizing.delete(binding.thread_id));
      authorizing.set(binding.thread_id, task);
      return task;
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
      const resolved = await backend.request<{ answers: Array<BbAnswerPresentation> }>('POST', `${BASE}/project-answer-parts`, {
        ...tuple(binding), answers,
      });
      return resolved.answers;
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
    async compose(binding, request) {
      let answer: { message_id: string; text: string } | undefined;
      const selection = request.input.selection;
      const quote = request.input.quotes.find((item) => item.source === 'chat' && item.id === binding.chat_id);
      const answerId = selection?.kind === 'study' ? undefined : selection?.message_id ?? quote?.message_id;
      if (answerId) {
        const session = requireSession();
        if (!hasBbChatSdk(session.client)) { throw new BbChatError('BB_SDK_UNAVAILABLE', 'The chat engine is unavailable.'); }
        const { threads } = session.client;
        const threadId = binding.thread_id;
        const thread = await threads.get({ threadId });
        if (thread.id !== threadId || thread.projectId !== binding.project_id || thread.providerId !== binding.provider_id) {
          throw new BbChatError('BB_CHAT_MISMATCH', 'The chat engine reported a different chat.');
        }
        let cursor: BbChatCursor | undefined;
        let collected: BbChatMessage | undefined;
        const visited = new Set<string>();
        for (let page = 0; page < 25; page += 1) {
          if (cursor) { visited.add(JSON.stringify(cursor)); }
          const timeline = await readBbChatPage(threads, threadId, cursor);
          const outcome = await readTurnOutcomes(threads, threadId, timeline);
          const completed = new Set([...outcome].flatMap(([id, state]) => state === 'done' ? [id] : []));
          const messages = await projectChatRows(timeline.rows, {
            engine: null, model: null, live: false, threadId, beforePartialTurnId: timeline.beforePartialTurnId,
            completedAnswerTurns: completed, turnOutcomes: outcome, resolveSources: async () => [],
          });
          const match = messages.find((item) => item.role === 'assistant' && item.state === 'done'
            && (item.id === (collected?.id ?? answerId) || item.bbAssistant?.fragments.some(({ id }) => id === answerId)));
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
        if (!answer) { throw new BbChatError('BB_SELECTION_UNAVAILABLE', 'The selected answer is unavailable. Your draft is still here.'); }
      }
      // A plan edit is sent separately from any accompanying user message.
      // It may steer an active turn or resume a chat after the agent stops.
      const { input } = request;
      const planEdit = !input.selection && !input.mentions.length && !input.quotes.length
        && !input.attachments.length && planChangeNote(input.text);
      try {
        const { text } = await backend.request<{ text: string }>('POST', `${BASE}/compose`, {
          ...tuple(binding), request_id: request.requestId, input: { ...request.input, context: request.context }, answer,
          ...(planEdit && { plan_change: true }),
        });
        return text;
      } catch (error) {
        if (error instanceof BbBackendError && error.code === 'BB_VISUAL_UNAVAILABLE') {
          throw new BbChatError(error.code, 'This agent cannot see the requested visual source. Choose text-only to send the transcript.');
        }
        if (error instanceof BbBackendError && error.code === 'BB_VISUAL_TEXT_UNAVAILABLE') {
          throw new BbChatError(error.code, 'The selected source has no available transcript for this agent. Your draft is still here.');
        }
        throw error;
      }
    },
  };
  const service = createBbChatService({ bindings, outbox: ledger, warn: options.warn, getSession() {
    const session = bootstrap.getSession();
    if (!session) { return undefined; }
    if (!hasBbChatSdk(session.client)) { throw new BbChatError('BB_SDK_UNAVAILABLE', 'The chat engine is unavailable.'); }
    return { ...session, client: session.client };
  } });
  const busy = () => preparing.size > 0 || authorizing.size > 0 || ledger.releasedCandidates().length > 0;
  return { ...service, prepareRuntimeGrants, busy, async close() {
    stopping.abort();
    await Promise.allSettled([...preparing, ...authorizing.values()]);
    ledger.close();
  } };
}
