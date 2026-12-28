import path from 'node:path';
import { bbActivity } from './activity';
import { createProductBbBackground } from './background';
import type { BbBackend } from './backend';
import type { BbBootstrap } from './bootstrap';
import { createBbArchivedDeletion } from './deleteArchived';
import type { BbChatProvider, BbChatRequest, BbChatResponse } from '../../frontend/src/api/bbChat';
import type { BbProviderRequest, BbProviderResult } from '../../frontend/src/api/bbProviders';
import { accountRoutePath } from './accountRouting';
import type { AccountRoute } from './accountRouting';
import { installedCli } from './installedCli';
import type { PaperChatListener } from '../paperContract';
import { createBbBatchExport } from './batchExport';
import { createBbChatWatch } from './chatWatch';
import { createChatActivity } from './chatActivity';
import { createBbChatHistory } from './chatHistory';
import { bbChatContent } from './content';
import { createProductBbChatService } from './chatProduct';
import { BbChatError } from './chatService';
import { registerBbIpc } from './ipc';
import { createProductBbCapabilities } from './productCapabilities';
import { createBbProviders } from './providers';

const READY_BUDGET_MS = 20_000;
// One full start of the agent service, which may take 20 seconds, and a second attempt after it.
const READ_BUDGET_MS = 30_000;
const NOT_STARTED = 'The agent service did not start.';
const ACCOUNTS_PENDING = 'SKAZ is applying account changes. Wait for active replies to finish and remove any blocked messages from the queue, then try again.';
const ACCOUNT_UNAVAILABLE = 'Check the selected model’s connection in Settings → Accounts & keys before sending.';

interface FeatureOptions {
  warn?: (message: string) => void;
  bootstrap: BbBootstrap;
  backend: BbBackend;
  profileDirectory: string;
  expectedId: () => number | null;
  invalidate: PaperChatListener;
  consumeTarget: (path: string) => Promise<boolean>;
  accountsChanged?: () => Promise<boolean>;
}

/** Wait for work to finish, but no longer than budgetMs. */
async function settled(work: Promise<void> | undefined, budgetMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([work, new Promise<void>(resolve => {
      timer = setTimeout(resolve, Math.max(0, budgetMs));
      timer.unref();
    })]);
  } finally { clearTimeout(timer); }
}

export function startBbFeatures({ bootstrap, backend, profileDirectory, expectedId, invalidate, consumeTarget, accountsChanged, warn }: FeatureOptions) {
  const activity = createChatActivity(bootstrap, (...change) => { invalidate(...change); history.wake(); },
    (chatId) => { void chats.settled(chatId); },
    (chatId, threadId) => { chats.resetList(); history.completed(chatId, threadId); });
  const chats = createProductBbChatService({
    getRouteProviderId: (provider, model) => providers.route(provider,model),
    bootstrap, backend, warn, beforePrompt, observe:activity.observe, journalPath: path.join(profileDirectory, 'bb-chat-outbox.sqlite'),
  });
  const history = createBbChatHistory({ bootstrap, backend, warn, read: (request) => chats.snapshotForContent(request) });
  const recover = () => {
    if (bootstrap.getSession()) {void chats.resumeCompactions().catch(() => warn?.('Could not restore queued compactions.'));}
  };
  const stopRecovery = bootstrap.onSessionChanged(recover);
  const capabilities = createProductBbCapabilities({ bootstrap, backend });
  let applyingAccounts: Promise<void> | undefined;
  async function refreshAccounts() {
    if (applyingAccounts) { return true; }
    if (!await accountsChanged?.()) { return !!applyingAccounts; }
    // A send or settings operation itself may keep BB busy. Let it finish before restarting.
    applyingAccounts ??= bootstrap.restartRuntime()
      .catch(() => warn?.('Could not restart the agent runtime.'))
      .finally(() => { applyingAccounts = undefined; });
    return true;
  }
  const providers = createBbProviders({
    profileDirectory, getContext: () => bootstrap.getProviderContext(), terminalCwd: path.join(profileDirectory, 'bb-provider-setup'),
    onForget: async () => { await refreshAccounts(); },
  });
  recover();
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
  async function beforePrompt(provider: BbChatProvider, model?: string | null, revision?: string | null) {
    const pending = 'Agent setup is in progress. Finish or cancel it before sending.';
    if (providers.busy(provider)) { throw new BbChatError('BB_CHAT_BUSY', pending); }
    const path = accountRoutePath(provider,model,providers.route(provider,model));
    const snapshot = await backend.request<AccountRoute>('GET',path).catch(()=>null);
    if (await refreshAccounts()) { throw new BbChatError('BB_CHAT_BUSY', ACCOUNTS_PENDING); }
    if (providers.busy(provider)) { throw new BbChatError('BB_CHAT_BUSY', pending); }
    if (snapshot && revision !== undefined && revision !== snapshot.revision) {
      throw new BbChatError('BB_ACCOUNT_CHANGED', 'Your accounts changed. Review the selected connection before sending.');
    }
    if (snapshot?.ready !== true || snapshot.problem !== null || installedCli(profileDirectory,provider)==='blocked'
        || (snapshot.revision !== null && (typeof snapshot.revision !== 'string' || !/^[a-f0-9]{32}$/u.test(snapshot.revision)))) {
      throw new BbChatError('BB_ACCOUNT_UNAVAILABLE', ACCOUNT_UNAVAILABLE);
    }
  }
  /** The window asks for agents and models before the service is up. Hold these reads until it is:
   * a start in progress is not an error that a person has to retry. */
  async function readProviders(request: BbProviderRequest): Promise<BbProviderResult> {
    const deadline = Date.now() + READ_BUDGET_MS;
    let restarted = false;
    for (;;) {
      const context = await bootstrap.whenConnected(Math.max(0, deadline - Date.now()));
      if (!context) { return { ok: false, error: NOT_STARTED }; }
      let changed = await refreshAccounts();
      if (!changed) {
        const result = await providers.dispatch(request);
        const current = bootstrap.getProviderContext();
        changed = await refreshAccounts();
        if (!changed && current?.client === context.client && (result.ok || current.projectId === context.projectId)) {
          return result;
        }
      }
      // Rows read before an account change belong to the previous account. Read them again after the restart.
      if (changed) {
        if (restarted) { return { ok: false, error: ACCOUNTS_PENDING }; }
        restarted = true;
        await settled(applyingAccounts, deadline - Date.now());
        if (applyingAccounts) { return { ok: false, error: ACCOUNTS_PENDING }; }
      }
    }
  }
  async function readyToSend() {
    await ready();
    if (await refreshAccounts()) { throw new BbChatError('BB_CHAT_BUSY', ACCOUNTS_PENDING); }
  }
  async function chat(request: BbChatRequest): Promise<BbChatResponse> {
    if (request.op === 'send' && request.startedAt === undefined) { request = { ...request, startedAt: Date.now() }; }
    // Track a cold send before waiting for BB. Stop must never queue behind startup.
    if (request.op === 'send') {return chats.dispatch(request,readyToSend);}
    if (request.op === 'cancelSend') {return chats.dispatch(request);}
    await ready();
    if (['retry','queueSend','continueWith','compact'].includes(request.op) && await refreshAccounts()) {
      return { kind:'error', code:'BB_CHAT_BUSY', message:ACCOUNTS_PENDING };
    }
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
      // The installer belongs to Electron. Polling it must not start or keep BB awake.
      if (request.action === 'installStatus') {return providers.dispatch(request);}
      bbActivity.touch('provider');
      if (request.action === 'models' || request.action === 'statuses') {return readProviders(request);}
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
