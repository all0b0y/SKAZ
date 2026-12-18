import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { hasErrorCode } from '../bbRuntimePolicy';
import type { BbChatBinding } from './chatBindings';
import type { ReleasedChatSend } from './chatOutbox';
import { hasReceipt } from './chatService';

export interface PendingNativeSend extends ReleasedChatSend {
  projectId: string;
  providerId: string;
}

/** Inspect the exact bundled build's queue without updating or releasing any stored row. */
export function pendingNativeSends(dataDir: string, candidates: ReadonlyArray<ReleasedChatSend>): Array<PendingNativeSend> {
  if (!candidates.length) { return []; }
  const file = join(dataDir, 'bb.db');
  try {
    const stat = lstatSync(file);
    if (
      !stat.isFile() || stat.nlink !== 1
      || (process.platform !== 'win32' && (stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0))
    ) {
      throw new Error('SKAZ requires a private BB queue database');
    }
  } catch (error) {
    if (hasErrorCode(error, 'ENOENT')) { return []; }
    throw error;
  }
  const database = new DatabaseSync(file, { readOnly: true });
  try {
    const lookup = database.prepare(`SELECT q.content, t.project_id AS projectId, t.provider_id AS providerId
      FROM queued_thread_messages q JOIN threads t ON t.id = q.thread_id
      WHERE q.id = ? AND q.thread_id = ? AND q.send_at IS NULL AND t.deleted_at IS NULL AND t.archived_at IS NULL`);
    return candidates.flatMap((row) => {
      const found = lookup.get(row.queuedId, row.threadId);
      if (typeof found?.content !== 'string' || typeof found.projectId !== 'string' || typeof found.providerId !== 'string') { return []; }
      let content: unknown;
      try { content = JSON.parse(found.content); } catch { return []; }
      return hasReceipt(content, row.requestId) ? [{ ...row, projectId: found.projectId, providerId: found.providerId }] : [];
    });
  } finally { database.close(); }
}

export function boundPendingSends(
  pending: ReadonlyArray<PendingNativeSend>, bindings: ReadonlyArray<BbChatBinding>, libraryId: string, hostId: string,
): Array<BbChatBinding> {
  const owned = new Map<string, BbChatBinding>();
  for (const binding of bindings) {
    if (binding.library_id === libraryId && binding.host_id === hostId && binding.archived_at_ms === null) {
      owned.set(binding.chat_id, binding);
    }
  }
  const matched = new Map<string, BbChatBinding>();
  for (const row of pending) {
    const binding = owned.get(row.chatId);
    if (binding && (row.libraryId === null || row.libraryId === libraryId) && binding.thread_id === row.threadId
      && binding.project_id === row.projectId && binding.provider_id === row.providerId) { matched.set(binding.chat_id, binding); }
  }
  return [...matched.values()];
}
