import path from 'node:path';
import { createProductBbBackground } from './background';
import type { BbBackend } from './backend';
import type { BbBootstrap } from './bootstrap';
import { createBbArchivedDeletion } from './deleteArchived';
import type { BbChatRequest, BbChatResponse } from '../../frontend/src/api/bbChat';
import type { PaperChatListener } from '../paperContract';
import { createBbBatchExport } from './batchExport';
import { createBbChatWatch } from './chatWatch';
import { bbChatContent } from './content';
import { createProductBbChatService } from './chatProduct';
import { registerBbIpc } from './ipc';
import { createProductBbCapabilities } from './productCapabilities';
import { createBbProviders } from './providers';

interface FeatureOptions {
  warn?: (message: string) => void;
  bootstrap: BbBootstrap;
  backend: BbBackend;
  profileDirectory: string;
  expectedId: () => number | null;
  invalidate: PaperChatListener;
  consumeTarget: (path: string) => Promise<boolean>;
}

export function startBbFeatures({ bootstrap, backend, profileDirectory, expectedId, invalidate, consumeTarget, warn }: FeatureOptions) {
  const chats = createProductBbChatService({
    bootstrap, backend, warn, journalPath: path.join(profileDirectory, 'bb-chat-outbox.sqlite'),
  });
  const capabilities = createProductBbCapabilities({ bootstrap, backend });
  const providers = createBbProviders({
    profileDirectory, getContext: () => bootstrap.getProviderContext(), terminalCwd: path.join(profileDirectory, 'bb-provider-setup'),
  });
  const background = createProductBbBackground({ bootstrap, backend });
  const events = createBbChatWatch(bootstrap, backend, invalidate);
  const deletion = createBbArchivedDeletion(bootstrap, backend);
  const changing = new Set<string>();
  async function chat(request: BbChatRequest): Promise<BbChatResponse> {
    if (request.op === 'saveAnswer' || request.op === 'saveChat' || request.op === 'export') {
      return bbChatContent(request, (snapshot) => chats.snapshotForContent(snapshot), backend, bootstrap);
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
  registerBbIpc(expectedId, {
    warmup: async () => { await bootstrap.getSession()?.client.warmup?.(); },
    watch: events.watch,
    exportItems: createBbBatchExport({ backend, bootstrap, dispatch: (request) => chats.snapshotForContent(request), consumeTarget }),
    status: () => bootstrap.getStatus(), chat,
    provider: (request) => providers.dispatch(request), capability: (request) => capabilities(request),
  });
  background.start();
  return {
    prepareRuntimeGrants: chats.prepareRuntimeGrants,
    async close() {
      events.stop();
      const results = await Promise.allSettled([background.stop(), providers.close()]);
      await chats.close();
      for (const result of results) {
        if (result.status === 'rejected') { throw result.reason; }
      }
    },
  };
}
