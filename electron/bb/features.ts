import path from 'node:path';
import { bbActivity } from './activity';
import { createProductBbBackground } from './background';
import type { BbBackend } from './backend';
import type { BbBootstrap } from './bootstrap';
import { createBbArchivedDeletion } from './deleteArchived';
import type { BbChatRequest, BbChatResponse } from '../../frontend/src/api/bbChat';
import type { PaperChatListener } from '../paperContract';
import { createBbBatchExport } from './batchExport';
import { createBbChatWatch } from './chatWatch';
import { createChatActivity } from './chatActivity';
import { createBbChatHistory } from './chatHistory';
import { bbChatContent } from './content';
import { createProductBbChatService } from './chatProduct';
import { registerBbIpc } from './ipc';
import { createProductBbCapabilities } from './productCapabilities';
import { createBbProviders } from './providers';

const READY_BUDGET_MS = 20_000;

interface FeatureOptions {
  warn?: (message: string) => void;
  bootstrap: BbBootstrap;
  backend: BbBackend;
  profileDirectory: string;
  expectedId: () => number | null;
  invalidate: PaperChatListener;
  consumeTarget: (path: string) => Promise<boolean>;
  onAccountsChanged?: () => Promise<void> | void;
}

export function startBbFeatures({ bootstrap, backend, profileDirectory, expectedId, invalidate, consumeTarget, onAccountsChanged, warn }: FeatureOptions) {
  const activity = createChatActivity(bootstrap, (...change) => { invalidate(...change); history.wake(); },
    (chatId) => { void chats.settled(chatId); },
    (chatId, threadId) => { chats.resetList(); history.completed(chatId, threadId); });
  const chats = createProductBbChatService({
    bootstrap, backend, warn, observe:activity.observe, journalPath: path.join(profileDirectory, 'bb-chat-outbox.sqlite'),
  });
  const history = createBbChatHistory({ bootstrap, backend, warn, read: (request) => chats.snapshotForContent(request) });
  const recover = () => {
    if (bootstrap.getSession()) {void chats.resumeCompactions().catch(() => warn?.('Could not restore queued compactions.'));}
  };
  const stopRecovery = bootstrap.onSessionChanged(recover);
  recover();
  const capabilities = createProductBbCapabilities({ bootstrap, backend });
  const providers = createBbProviders({
    profileDirectory, getContext: () => bootstrap.getProviderContext(), terminalCwd: path.join(profileDirectory, 'bb-provider-setup'),
    onForget: onAccountsChanged,
  });
  const background = createProductBbBackground({ bootstrap, backend });
  const events = createBbChatWatch(bootstrap, backend, invalidate);
  let watchVersion = 0;
  const deletion = createBbArchivedDeletion(bootstrap, backend);
  const changing = new Set<string>();
  const unbusy = [
    bbActivity.addBusy(async () => changing.size > 0 || providers.busy() || await chats.busy()
      || changing.size > 0 || providers.busy()),
    bbActivity.addBusy(async () => {
      const session = bootstrap.getSession();
      if (!session) { return false; }
      const page = await session.client.threads.list({ projectId: session.projectId, includeHidden: true, limit: 100 });
      return session !== bootstrap.getSession() ||
        JSON.stringify(page).match(/"status":"(?:active|running|starting|stopping)"|"hasPendingInteraction":true/u) !== null;
    }),
  ];
  const ready = async () => { await bootstrap.whenReady(READY_BUDGET_MS); };
  async function chat(request: BbChatRequest): Promise<BbChatResponse> {
    if (request.op === 'send' && request.startedAt === undefined) { request = { ...request, startedAt: Date.now() }; }
    // Track a cold send before waiting for BB. Stop must never queue behind startup.
    if (request.op === 'send') {return chats.dispatch(request,ready);}
    if (request.op === 'cancelSend') {return chats.dispatch(request);}
    await ready();
    if (request.op === 'saveAnswer' || request.op === 'saveChat' || request.op === 'export') {
      return bbChatContent(request, chats.snapshotForContent, backend, bootstrap);
    }
    if (request.op === 'list' && request.includeArchived) { await deletion.reconcile(); }
    if (request.op !== 'archive' && request.op !== 'restore' && request.op !== 'deleteArchived') { return chats.dispatch(request); }
    if (changing.has(request.chatId)) { return { kind: 'error', code: 'BB_CHAT_BUSY', message: 'A change to this conversation is pending.' }; }
    changing.add(request.chatId);
    try {
      if (request.op === 'deleteArchived') { return await deletion.remove(request.chatId); }
      if (request.op === 'restore') {
        const pending = await backend.request<Array<{ chat_id: string }>>('GET', '/kb/internal/bb/deletions');
        if (pending.some((row) => row.chat_id === request.chatId)) {
          return { kind: 'error', code: 'BB_DELETE_PENDING', message: 'Complete the pending deletion before restoring.' };
        }
      }
      return await chats.dispatch(request);
    } finally { changing.delete(request.chatId); }
  }
  const exportItems = createBbBatchExport({ backend, bootstrap, dispatch: chats.snapshotForContent, consumeTarget });
  registerBbIpc(expectedId, {
    warmup: async () => {
      bbActivity.touch('warmup');
      void bootstrap.ensureStarted();
      await bootstrap.getSession()?.client.warmup?.();
    },
    watch: async (id, seen) => {
      const version = ++watchVersion;
      if (id !== null && !bootstrap.getSession()) { await ready(); }
      if (version === watchVersion) { await events.watch(id, seen); }
    },
    exportItems: async (input) => { await ready(); return exportItems(input); },
    status: () => bootstrap.getStatus(), chat,
    provider: async (request) => {
      bbActivity.touch('provider');
      if (!['signInOutput', 'cancelSignIn', 'forget'].includes(request.action)) { await bootstrap.ensureStarted(); }
      return providers.dispatch(request);
    },
    capability: async (request) => { await ready(); return capabilities(request); },
  });
  background.start();
  return {
    prepareRuntimeGrants: chats.prepareRuntimeGrants,
    async close() {
      watchVersion++;
      stopRecovery();
      activity.stop();
      events.stop();
      for (const remove of unbusy) { remove(); }
      const results = await Promise.allSettled([background.stop(), providers.close(), history.stop()]);
      await chats.close();
      for (const result of results) {
        if (result.status === 'rejected') { throw result.reason; }
      }
    },
  };
}
