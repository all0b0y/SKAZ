import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

export type ChatSendPhase = 'reserve' | 'reserving' | 'reserved' | 'sending' | 'sent' | 'queued';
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
  markSent?(chatId: string, requestId: string): void;
  hasPending?(chatId: string): boolean;
  retireMissing?(chatId: string, activeQueueIds: ReadonlySet<string>): void;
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

const PHASES: ReadonlySet<unknown> = new Set(['reserve', 'reserving', 'reserved', 'sending', 'sent', 'queued']);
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
    CREATE TABLE IF NOT EXISTS activation_requests (
      chat_id TEXT PRIMARY KEY, request_id TEXT NOT NULL
    ) STRICT;`);
    const columns = db.prepare('PRAGMA table_info(pending_sends)').all();
    if (!columns.some((column) => column.name === 'library_id')) {
      db.exec('ALTER TABLE pending_sends ADD COLUMN library_id TEXT;');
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
    WHERE chat_id = ? AND request_id = ? AND phase IN ('sending', 'queued')`);
  const hasPendingStmt = db.prepare(`SELECT 1 FROM pending_sends WHERE chat_id = ? AND phase IN ('sending', 'queued') LIMIT 1`);
  const pendingForChatStmt = db.prepare(`SELECT request_id AS requestId, queued_id AS queuedId
    FROM pending_sends WHERE chat_id = ? AND phase IN ('sending', 'queued')`);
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
    retireMissing(chatId, activeQueueIds) {
      for (const { requestId, queuedId } of pendingForChatStmt.all(chatId)) {
        if (typeof requestId === 'string' && (typeof queuedId !== 'string' || !activeQueueIds.has(queuedId))) {
          markSentStmt.run(chatId, requestId);
        }
      }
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
