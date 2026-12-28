// @vitest-environment node

import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, it, vi } from 'vitest';
import type { BbBackend } from './backend';
import type { BbChatBinding } from './chatBindings';
import { openBbChatOutbox } from './chatOutbox';
import { createProductBbChatService } from './chatProduct';
import { invalidateSkazMcpGrants, writeSkazMcpGrant } from './grants';

const ROOTS: Array<string> = [];
const nativeThread = 'thr_test';
const foreignThread = 'thr_foreign';
const hostId = 'host_test';
const requestId = '23d45a27-342e-4cc0-8e4a-a8b9d619896b';
const oldPort = 18_001;
const port = 18_002;
const oldGrant = 'a'.repeat(43);
const activeGrant = 'b'.repeat(43);
const binding = {
  chat_id: 'chat-local', thread_id: nativeThread, project_id: 'test-project', host_id: hostId, provider_id: 'acp-hermes-agent',
  library_id: 'library-local', scope_revision: 'source-revision', scope: { kind: 'all' }, archived_at_ms: null,
  title: 'A chat', model: null,
} satisfies BbChatBinding;

afterEach(() => {
  for (const root of ROOTS.splice(0)) { rmSync(root, { recursive: true, force: true }); }
});

function profile() {
  const root = mkdtempSync(join(tmpdir(), 'skaz-c5-grant-'));
  ROOTS.push(root);
  const dataDir = join(root, 'bb');
  mkdirSync(dataDir, { mode: 0o700 });
  const journalPath = join(root, 'bb-chat-outbox.sqlite');
  return { root, dataDir, journalPath };
}

const filename = (threadId: string) => `${createHash('sha256').update(threadId).digest('hex')}.json`;
const grantFor = (threadId: string) => ({
  threadId, projectId: binding.project_id, hostId, providerId: binding.provider_id, port: oldPort,
  expiresAtMs: Date.now() + 100_000, grant: oldGrant, dispatchKey: 'c'.repeat(43),
});
const receipt = (id: string) => JSON.stringify([{ type: 'text', text: `SKAZ transport receipt ${id}`, visibility: 'agent-only' }]);

function seedQueues(dataDir: string, journalPath: string) {
  const file = join(dataDir, 'bb.db');
  const db = new DatabaseSync(file);
  try {
    db.exec(`CREATE TABLE threads (id TEXT PRIMARY KEY, project_id TEXT, provider_id TEXT, archived_at INTEGER, deleted_at INTEGER);
      CREATE TABLE queued_thread_messages (id TEXT PRIMARY KEY, thread_id TEXT, content TEXT, send_at INTEGER);
      INSERT INTO threads (id, project_id, provider_id) VALUES
        ('${nativeThread}', '${binding.project_id}', '${binding.provider_id}'),
        ('${foreignThread}', 'foreign-project', '${binding.provider_id}');`);
    const add = db.prepare('INSERT INTO queued_thread_messages VALUES (?, ?, ?, ?)');
    add.run('current-row', nativeThread, receipt(requestId), null);
    add.run('held-placeholder', nativeThread, receipt('held'), Date.now() + 90_000_000);
    add.run('foreign-row', foreignThread, receipt('foreign-pending'), null);
  } finally { db.close(); }
  chmodSync(file, 0o600);
  const ledger = openBbChatOutbox(journalPath);
  try {
    const common = { fingerprint: 'f', phase: 'queued' as const, threadId: nativeThread, chatId: binding.chat_id, libraryId: binding.library_id };
    ledger.save({ ...common, requestId, queuedId: 'current-row' });
    ledger.save({ ...common, requestId: 'held', queuedId: 'held-placeholder' });
    ledger.save({ ...common, requestId: 'already-consumed', queuedId: 'removed-row' });
    ledger.save({ ...common, requestId: 'foreign-pending', chatId: 'foreign-chat', libraryId: 'foreign-lib',
      threadId: foreignThread, queuedId: 'foreign-row' });
  } finally { ledger.close(); }
}

it('invalidates owned grants on quit and leaves links and unrelated durable files alone', () => {
  const { root, dataDir, journalPath } = profile();
  writeFileSync(journalPath, 'durable test journal');
  writeSkazMcpGrant(dataDir, grantFor(nativeThread));
  const directory = join(dataDir, 'skaz-mcp-grants');
  const external = join(root, 'external');
  writeFileSync(external, 'outside dedicated grant directory');
  symlinkSync(external, join(directory, filename(foreignThread)));
  writeFileSync(join(directory, 'unrelated.txt'), 'keep');
  invalidateSkazMcpGrants(dataDir);
  expect(existsSync(join(directory, filename(nativeThread)))).toBe(false);
  expect(readFileSync(external, 'utf8')).toBe('outside dedicated grant directory');
  expect(readFileSync(join(directory, 'unrelated.txt'), 'utf8')).toBe('keep');
  expect(readFileSync(journalPath, 'utf8')).toBe('durable test journal');
});

it('refuses a symbolic-link grant directory without opening its target', () => {
  const { root, dataDir } = profile();
  const external = join(root, 'external');
  mkdirSync(external, { mode: 0o700 });
  symlinkSync(external, join(dataDir, 'skaz-mcp-grants'));
  expect(() => invalidateSkazMcpGrants(dataDir)).toThrow('private BB grant directory');
});

it('cold-start stages the new C3 grant for the one live matching queue row', async () => {
  const { dataDir, journalPath } = profile();
  seedQueues(dataDir, journalPath);
  writeFileSync(join(dataDir, 'host-id'), hostId, { mode: 0o600 });
  writeSkazMcpGrant(dataDir, grantFor(nativeThread));
  invalidateSkazMcpGrants(dataDir);
  const library = { state: 'ready', library_id: binding.library_id };
  const backend: BbBackend = { request: vi.fn() };
  const request = vi.mocked(backend.request);
  request
    .mockResolvedValueOnce(library)
    .mockResolvedValueOnce({ bindings: [binding] })
    .mockResolvedValueOnce({ binding, port, activation_id: 'activation-new', dispatch_key: 'd'.repeat(43), humanizer_enabled: false,
      expires_at_ms: Date.now() + 90_000, url: `http://127.0.0.1:${port}/kb/mcp/bb/${nativeThread}`, grant: activeGrant })
    .mockResolvedValueOnce(library);
  const host = { port };
  const service = createProductBbChatService({ bootstrap: { getSession: () => undefined }, backend, journalPath });
  try { await service.prepareRuntimeGrants(dataDir, new AbortController().signal, () => host); }
  finally { await service.close(); }

  const activations = request.mock.calls.filter(([method, pathname]) => method === 'POST' && pathname === '/kb/internal/bb/activate');
  expect(activations).toHaveLength(1);
  expect(activations[0]?.[2]).toMatchObject({ thread_id: nativeThread, chat_id: binding.chat_id,
    expected_scope_revision: binding.scope_revision });
  const grants = join(dataDir, 'skaz-mcp-grants');
  expect(JSON.parse(readFileSync(join(grants, filename(nativeThread)), 'utf8'))).toMatchObject({
    port, grant: activeGrant, dispatchKey: 'd'.repeat(43),
  });
  expect(existsSync(join(grants, filename(foreignThread)))).toBe(false);
  const queue = new DatabaseSync(join(dataDir, 'bb.db'), { readOnly: true });
  try { expect(queue.prepare('SELECT count(*) AS count FROM queued_thread_messages').get()).toEqual({ count: 3 }); }
  finally { queue.close(); }
  const journal = openBbChatOutbox(journalPath);
  try { expect(journal.get(requestId)).toMatchObject({ phase: 'queued', queuedId: 'current-row', libraryId: binding.library_id }); }
  finally { journal.close(); }
});
