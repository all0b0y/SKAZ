import type { BbChatResponse } from '../../frontend/src/api/bbChat';
import type { BbBackend } from './backend';
import type { BbSession } from './bootstrap';
import type { BbChatBinding, BbChatTuple } from './chatBindings';
import { record } from './capabilityValues';
import { conversationChain } from './chatContinuation';

type ArchiveSession = Pick<BbSession, 'libraryId' | 'projectId' | 'hostId'> & {
  client: { threads: Pick<BbSession['client']['threads'], 'get' | 'archive' | 'delete'> };
};

const ROOT = '/kb/internal/bb/deletions';
const refused = (message: string): BbChatResponse => ({ kind: 'error', code: 'BB_DELETE_UNAVAILABLE', message });

async function state(session: ArchiveSession, tuple: BbChatTuple) {
  try {
    const thread = await session.client.threads.get({ threadId: tuple.thread_id });
    if (thread.id !== tuple.thread_id || thread.projectId !== tuple.project_id || thread.providerId !== tuple.provider_id) {
      throw new Error('Conversation identity changed.');
    }
    if (typeof thread.deletedAt === 'number') { return 'deleted'; }
    return typeof thread.archivedAt === 'number' ? 'archived' : 'present';
  } catch (error) {
    if (record(error)?.status === 404) { return 'deleted'; }
    throw error;
  }
}

export function createBbArchivedDeletion(bootstrap: { getSession(): ArchiveSession | undefined }, backend: BbBackend) {
  let reconciling: Promise<void> | null = null;
  async function remove(chatId: string): Promise<BbChatResponse> {
    try {
      const session = bootstrap.getSession();
      if (!session) { return refused('The chat engine is unavailable.'); }
      const row = await backend.request<BbChatBinding>('GET', '/kb/internal/bb/bindings/' + chatId);
      if (row.library_id !== session.libraryId || row.project_id !== session.projectId || row.host_id !== session.hostId
        || typeof row.archived_at_ms !== 'number' || row.chat_id !== chatId) { return refused('Only a chat archived in this library can be deleted.'); }
      if (row.continuation_leaf_id) { return refused('Reopen the latest agent session before deleting this conversation.'); }
      const chain = await conversationChain(row, id => backend.request<BbChatBinding>('GET', '/kb/internal/bb/bindings/' + id));
      if (chain.some(part => typeof part.archived_at_ms !== 'number' || (part !== row && part.continuation_leaf_id !== row.chat_id))) {
        return refused('The conversation history changed. Reopen the archive.');
      }
      for (const part of [...chain].reverse()) {
        const result = await removeOne(session, part);
        if (result.kind !== 'done') { return result; }
      }
      return { kind: 'done', ...(chain.length > 1 && { chainIds: chain.map(part => part.chat_id) }) };
    } catch { return refused('Couldn’t confirm deletion of the archived chat.'); }
  }

  async function removeOne(session: ArchiveSession, row: BbChatBinding): Promise<BbChatResponse> {
    try {
      const tuple = { chat_id: row.chat_id, thread_id: row.thread_id, project_id: row.project_id, host_id: row.host_id, provider_id: row.provider_id };
      if (bootstrap.getSession() !== session) { return refused('The active library changed.'); }
      // Cancellation is safe only until delete may have reached the engine. The
      // backend verifies the complete tuple and library again, including on cancel.
      const cancel = async (reason: string) => {
        await backend.request('POST', ROOT + '/cancel', tuple);
        return refused(reason);
      };
      let status;
      try {
        await backend.request('POST', ROOT + '/prepare', tuple);
        if (bootstrap.getSession() !== session) { throw new Error('The active library changed.'); }
        status = await state(session, tuple);
        if (status === 'present' && bootstrap.getSession() === session) {
          await session.client.threads.archive({ threadId: tuple.thread_id });
          status = await state(session, tuple);
        }
      } catch {
        return await cancel('Couldn’t verify the archive in the chat engine.');
      }
      if (status !== 'deleted') {
        if (bootstrap.getSession() !== session) { return await cancel('The active library changed.'); }
        if (status !== 'archived') { return await cancel('The chat engine did not archive the conversation.'); }
        try { await session.client.threads.delete({ threadId: tuple.thread_id, childThreadsConfirmed: false }); }
        catch (error) {
          const status = record(error)?.status;
          if (typeof status === 'number' && status >= 400 && status < 500 && status !== 404) {
            return await cancel('The chat engine declined deletion. Check for dependent chats.');
          }
          return refused('Deletion is unconfirmed. Reopen the archive to check its status.');
        }
      }
      if (bootstrap.getSession() !== session) { return refused('The active library changed.'); }
      await backend.request('POST', ROOT + '/finish', tuple);
      return { kind: 'done' };
    } catch { return refused('Couldn’t confirm deletion of the archived chat.'); }
  }

  // Reading the archive repairs local metadata only when the already approved SDK deletion finished.
  // A thread still present in bb awaits a new explicit click.
  async function reconcile() {
    const session = bootstrap.getSession();
    if (!session) { return; }
    const pending = await backend.request<Array<BbChatTuple>>('GET', ROOT);
    for (const tuple of pending) {
      if (session !== bootstrap.getSession()) { return; }
      if (tuple.host_id !== session.hostId || tuple.project_id !== session.projectId) { continue; }
      const confirmed = await state(session, tuple).catch(() => undefined);
      if (confirmed === 'deleted' && session === bootstrap.getSession()) {
        await backend.request('POST', ROOT + '/finish', tuple);
      }
    }
  }
  return {
    remove,
    reconcile() { reconciling ??= reconcile().finally(() => { reconciling = null; }); return reconciling; },
  };
}
