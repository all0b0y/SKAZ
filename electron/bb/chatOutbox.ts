import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

export type ChatSendPhase = 'reserve' | 'reserving' | 'reserved' | 'sending' | 'sent' | 'queued' | 'uncertain' | 'cancelled';
export interface ChatSendRecord {
  requestId: string;
  chatId: string;
  fingerprint: string;
  phase: ChatSendPhase;
  threadId: string | null;
  queuedId: string | null;
  libraryId?: string | null;
}
export interface ChatSendStore {
  get(requestId: string): ChatSendRecord | null;
  save(entry: ChatSendRecord): void;
  releasedCandidates?(): Array<ReleasedChatSend>;
  markSent?(chatId: string, requestId: string): void;
  syncPending?(libraryId: string, threadId: string): Array<'rename' | 'configure'>;
  syncFlag?(libraryId: string, threadId: string, op: 'rename' | 'configure', pending: boolean): void;
  hasPending?(chatId: string): boolean;
  retireMissing?(chatId: string, activeQueueIds: ReadonlySet<string>, confirmed?: ReadonlySet<string>): void;
  cancelQueued?(chatId: string, queuedId: string, requestId?: string): void;
  cancelledRequests?(libraryId: string, threadId: string, chatId: string, queuedId?: string):
    Array<{requestId: string; pending: boolean}>;
  acknowledgeCancellation?(chatId: string, requestId: string): void;
  /** Which compactions of a thread the user asked for. The engine records only that one ran. */
  askedCompaction?(libraryId: string, threadId: string, seq: number): void;
  askedCompactions?(libraryId: string, threadId: string): ReadonlySet<number>;
}
export interface ReleasedChatSend {
  requestId: string;
  chatId: string;
  threadId: string;
  queuedId: string;
  libraryId: string | null;
}

export interface ChatActivationStore {
  activationRequest(chatId: string): string;
  rotateActivationRequest(chatId: string, oldRequest: string): string;
}

const PHASES: ReadonlySet<unknown> = new Set(['reserve', 'reserving', 'reserved', 'sending', 'sent', 'queued', 'uncertain', 'cancelled']);
const isPhase = (value: unknown): value is ChatSendPhase => PHASES.has(value);
const nullableString = (value: unknown): value is string | null => typeof value === 'string' || value === null;

export function openBbChatOutbox(path: string): ChatSendStore & ChatActivationStore & { releasedCandidates(): Array<ReleasedChatSend>; close(): void } {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA busy_timeout=1500; BEGIN IMMEDIATE;');
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS pending_sends (
      request_id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, fingerprint TEXT NOT NULL,
      phase TEXT NOT NULL, thread_id TEXT, queued_id TEXT, library_id TEXT
    ) STRICT;
    CREATE TABLE IF NOT EXISTS pending_sync (
      library_id TEXT NOT NULL, thread_id TEXT NOT NULL, op TEXT NOT NULL, PRIMARY KEY(library_id, thread_id, op)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS activation_requests (
      chat_id TEXT PRIMARY KEY, request_id TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS asked_compactions (
      library_id TEXT NOT NULL, thread_id TEXT NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY(library_id, thread_id, seq)
    ) STRICT;`);
    const columns = db.prepare('PRAGMA table_info(pending_sends)').all();
    if (!columns.some((column) => column.name === 'library_id')) {
      db.exec('ALTER TABLE pending_sends ADD COLUMN library_id TEXT;');
    }
    if (!columns.some((column) => column.name === 'cancel_pending')) {
      db.exec('ALTER TABLE pending_sends ADD COLUMN cancel_pending INTEGER NOT NULL DEFAULT 0;');
      // Earlier builds confirmed removal in BB, leaving a prepared input in the local library.
      db.exec("UPDATE pending_sends SET cancel_pending = 1 WHERE phase = 'cancelled'");
    }
    db.exec('COMMIT;');
  } catch (error) {
    db.exec('ROLLBACK;');
    db.close();
    throw error;
  }
  const select = db.prepare(`SELECT request_id AS requestId, chat_id AS chatId, fingerprint, phase,
    thread_id AS threadId, queued_id AS queuedId, library_id AS libraryId FROM pending_sends WHERE request_id = ?`);
  const save = db.prepare(`INSERT INTO pending_sends (request_id, chat_id, fingerprint, phase, thread_id, queued_id, library_id)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(request_id) DO UPDATE SET phase=excluded.phase, thread_id=excluded.thread_id, queued_id=excluded.queued_id,
      library_id=COALESCE(pending_sends.library_id, excluded.library_id)
    WHERE pending_sends.chat_id=excluded.chat_id AND pending_sends.fingerprint=excluded.fingerprint
      AND (pending_sends.library_id IS NULL OR excluded.library_id IS NULL OR pending_sends.library_id=excluded.library_id)`);
  const released = db.prepare(`SELECT request_id AS requestId, chat_id AS chatId, thread_id AS threadId,
    queued_id AS queuedId, library_id AS libraryId FROM pending_sends
    WHERE phase IN ('sending', 'queued') AND thread_id IS NOT NULL AND queued_id IS NOT NULL`);
  const markSentStmt = db.prepare(`UPDATE pending_sends SET phase = 'sent'
    WHERE chat_id = ? AND request_id = ? AND phase IN ('sending', 'queued', 'uncertain')`);
  const hasPendingStmt = db.prepare(`SELECT 1 FROM pending_sends WHERE chat_id = ? AND phase IN ('sending', 'queued') LIMIT 1`);
  const unknown = db.prepare(`UPDATE pending_sends SET phase = 'uncertain'
    WHERE chat_id = ? AND request_id = ? AND phase IN ('sending', 'queued')`);
  const cancel = db.prepare(`UPDATE pending_sends SET phase = 'cancelled', cancel_pending = ?
    WHERE chat_id = ? AND queued_id = ? AND phase IN ('reserved', 'sending', 'queued', 'uncertain')
    AND (? IS NULL OR request_id = ?)`);
  const cancelled = db.prepare(`SELECT request_id AS requestId, cancel_pending AS pending FROM pending_sends
    WHERE library_id = ? AND thread_id = ? AND chat_id = ? AND phase = 'cancelled'
    AND ((? IS NULL AND cancel_pending = 1) OR queued_id = ?)`);
  const acknowledge = db.prepare(`UPDATE pending_sends SET cancel_pending = 0
    WHERE chat_id = ? AND request_id = ? AND phase = 'cancelled'`);
  const pendingForChatStmt = db.prepare(`SELECT request_id AS requestId, queued_id AS queuedId
    FROM pending_sends WHERE chat_id = ? AND phase IN ('sending', 'queued')`);
  const pendingSync = db.prepare('SELECT op FROM pending_sync WHERE library_id = ? AND thread_id = ?');
  const beginSync = db.prepare('INSERT OR IGNORE INTO pending_sync VALUES (?, ?, ?)');
  const endSync = db.prepare('DELETE FROM pending_sync WHERE library_id = ? AND thread_id = ? AND op = ?');
  const askCompaction = db.prepare('INSERT OR IGNORE INTO asked_compactions VALUES (?, ?, ?)');
  const askedCompactions = db.prepare('SELECT seq FROM asked_compactions WHERE library_id = ? AND thread_id = ?');
  const saveActivation = db.prepare('INSERT OR IGNORE INTO activation_requests VALUES (?, ?)');
  const selectActivation = db.prepare('SELECT request_id FROM activation_requests WHERE chat_id = ?');
  const rotate = db.prepare('UPDATE activation_requests SET request_id = ? WHERE chat_id = ? AND request_id = ?');
  function readActivation(chatId: string): string {
    const requestId = selectActivation.get(chatId)?.request_id;
    if (typeof requestId !== 'string') { throw new Error('Chat authorization request ID is missing.'); }
    return requestId;
  }
  return {
    get(requestId) {
      const row = select.get(requestId);
      if (!row) { return null; }
      const { chatId, fingerprint, phase, threadId, queuedId, libraryId } = row;
      if (typeof chatId !== 'string' || typeof fingerprint !== 'string' || !isPhase(phase)
        || !nullableString(threadId) || !nullableString(queuedId) || !nullableString(libraryId)) {
        throw new Error('Invalid saved SKAZ chat delivery.');
      }
      return { requestId, chatId, fingerprint, phase, threadId, queuedId, libraryId };
    },
    save(row) {
      const result = save.run(row.requestId, row.chatId, row.fingerprint, row.phase, row.threadId, row.queuedId, row.libraryId ?? null);
      if (!result.changes) { throw new Error('Chat send request ID already applies to another message.'); }
    },
    releasedCandidates() {
      return released.all().flatMap(({ requestId, chatId, threadId, queuedId, libraryId }) =>
        typeof requestId === 'string' && typeof chatId === 'string' && typeof threadId === 'string'
          && typeof queuedId === 'string' && nullableString(libraryId) ? [{ requestId, chatId, threadId, queuedId, libraryId }] : []);
    },
    markSent(chatId, requestId) {
      markSentStmt.run(chatId, requestId);
    },
    hasPending(chatId) {
      return Boolean(hasPendingStmt.get(chatId));
    },
    cancelQueued(chatId, queuedId, requestId) {
      cancel.run(requestId ? 1 : 0, chatId, queuedId, requestId ?? null, requestId ?? null);
    },
    cancelledRequests(libraryId, threadId, chatId, queuedId) {
      return cancelled.all(libraryId, threadId, chatId, queuedId ?? null, queuedId ?? null)
        .flatMap(({requestId,pending}) => typeof requestId === 'string' ? [{requestId,pending:pending === 1}] : []);
    },
    acknowledgeCancellation(chatId, requestId) { acknowledge.run(chatId, requestId); },
    retireMissing(chatId, activeQueueIds, confirmed) {
      for (const { requestId, queuedId } of pendingForChatStmt.all(chatId)) {
        if (typeof requestId === 'string' && (typeof queuedId !== 'string' || !activeQueueIds.has(queuedId))) {
          (confirmed?.has(requestId) ? markSentStmt : unknown).run(chatId, requestId);
        }
      }
    },
    syncPending(libraryId, threadId) {
      return pendingSync.all(libraryId, threadId).flatMap(({ op }) => op === 'configure' || op === 'rename' ? [op] : []);
    },
    syncFlag(libraryId, threadId, op, pending) {
      (pending ? beginSync : endSync).run(libraryId, threadId, op);
    },
    askedCompaction(libraryId, threadId, seq) { askCompaction.run(libraryId, threadId, seq); },
    askedCompactions(libraryId, threadId) {
      return new Set(askedCompactions.all(libraryId, threadId).flatMap(({ seq }) => typeof seq === 'number' ? [seq] : []));
    },
    activationRequest(chatId) {
      saveActivation.run(chatId, randomUUID());
      return readActivation(chatId);
    },
    rotateActivationRequest(chatId, oldRequest) {
      rotate.run(randomUUID(), chatId, oldRequest);
      return readActivation(chatId);
    },
    close() { db.close(); },
  };
}
