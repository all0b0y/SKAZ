// @vitest-environment node

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { openBbChatOutbox } from './chatOutbox';

it('migrates pending deliveries and preserves the initialized library identity', () => {
  const temporary = mkdtempSync(join(tmpdir(), 'skaz-c5-outbox-'));
  try {
    const file = join(temporary, 'outbox.db');
    const prior = new DatabaseSync(file);
    try {
      prior.exec(`CREATE TABLE pending_sends (
        request_id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, fingerprint TEXT NOT NULL,
        phase TEXT NOT NULL, thread_id TEXT, queued_id TEXT
      ) STRICT;
      INSERT INTO pending_sends VALUES ('request', 'chat', 'fingerprint', 'reserved', 'thread', 'queue');`);
    } finally { prior.close(); }

    const current = openBbChatOutbox(file);
    try {
      const pending = current.get('request');
      expect(pending).toMatchObject({ libraryId: null, phase: 'reserved', threadId: 'thread', queuedId: 'queue' });
      if (!pending) { throw new Error('The migrated delivery is missing.'); }
      current.save({ ...pending, libraryId: 'original-library' });
      current.save({ ...pending, phase: 'queued' });
      expect(() => current.save({ ...pending, libraryId: 'other-library' })).toThrow();
      expect(current.get('request')).toMatchObject({ libraryId: 'original-library', phase: 'queued' });
    } finally { current.close(); }
  } finally { rmSync(temporary, { recursive: true, force: true }); }
});
