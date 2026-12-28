// @vitest-environment node

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { openBbChatOutbox } from './chatOutbox';

it('replays pre-upgrade confirmed queue removals only in their original library', () => {
  const temporary = mkdtempSync(join(tmpdir(), 'skaz-cancel-outbox-'));
  try {
    const file = join(temporary, 'outbox.db');
    const prior = new DatabaseSync(file);
    try {
      prior.exec(`CREATE TABLE pending_sends (
        request_id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, fingerprint TEXT NOT NULL,
        phase TEXT NOT NULL, thread_id TEXT, queued_id TEXT, library_id TEXT
      ) STRICT;
      INSERT INTO pending_sends VALUES
        ('accepted','chat','a','sent','thread','old','lib'),
        ('deleted','chat','b','cancelled','thread','cancelled-row','lib'),
        ('waiting','chat','c','queued','thread','other','lib'),
        ('unknown','chat','d','uncertain','thread','missing','lib');`);
    } finally { prior.close(); }
    const migrated = openBbChatOutbox(file);
    try {
      expect(migrated.cancelledRequests?.('lib','thread','chat')).toEqual([{requestId:'deleted',pending:true}]);
      expect(migrated.cancelledRequests?.('lib','wrong-thread','chat')).toEqual([]);
      expect(migrated.cancelledRequests?.('other','thread','chat')).toEqual([]);
      expect(migrated.cancelledRequests?.('lib','thread','other')).toEqual([]);
      migrated.acknowledgeCancellation?.('chat','deleted');
    } finally { migrated.close(); }
    const current = openBbChatOutbox(file);
    try {
      expect(current.cancelledRequests?.('lib','thread','chat')).toEqual([]);
    } finally { current.close(); }
  } finally { rmSync(temporary,{recursive:true,force:true}); }
});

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
      current.cancelQueued?.('chat', 'queue', 'request');
    } finally { current.close(); }
    const reopened = openBbChatOutbox(file);
    try {
      expect(reopened.cancelledRequests?.('wrong-library','thread','chat')).toEqual([]);
      expect(reopened.cancelledRequests?.('original-library','thread','chat')).toEqual([
        {requestId:'request', pending:true},
      ]);
      reopened.acknowledgeCancellation?.('chat','request');
      expect(reopened.cancelledRequests?.('original-library','thread','chat')).toEqual([]);
      expect(reopened.cancelledRequests?.('original-library','thread','chat','queue')).toEqual([
        {requestId:'request',pending:false},
      ]);
    } finally { reopened.close(); }
  } finally { rmSync(temporary, { recursive: true, force: true }); }
});
