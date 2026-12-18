// @vitest-environment node

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BbChatBinding, BbChatBindings } from './chatBindings';
import { createLiveAssistantText } from './chatLiveText';
import { openBbChatOutbox } from './chatOutbox';
import { createBbChatService } from './chatService';
import { isPlanCall } from './chatTimeline';
import { libraryAction, normalizeSkazToolName } from './materialActivity';

const tempDirs: Array<string> = [];

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Group 2 BB & Electron regressions', () => {
  it('normalizes OpenCode skaz_skaz_ and Hermes mcp__editor_skaz_ prefixes', () => {
    expect(normalizeSkazToolName('skaz_skaz_plan')).toBe('skaz_plan');
    expect(normalizeSkazToolName('mcp__editor_skaz_12ab34cd__skaz_search')).toBe('skaz_search');
    expect(libraryAction('mcp__editor_skaz_deadbeef__skaz_read_page', true)?.name).toBe('skaz_read_page');
    expect(isPlanCall({ kind: 'work', workKind: 'tool', toolName: 'skaz_skaz_plan' } as never)).toBe(true);
    expect(isPlanCall({ kind: 'work', workKind: 'tool', toolName: 'mcp__editor_skaz_01234567__skaz_plan' } as never)).toBe(true);
  });

  it('transitions queued outbox rows to sent via markSent and retireMissing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'skaz-outbox-'));
    tempDirs.push(dir);
    const outbox = openBbChatOutbox(join(dir, 'outbox.db'));
    try {
      outbox.save({
        requestId: 'req-1',
        chatId: 'chat-1',
        fingerprint: 'fp-1',
        phase: 'queued',
        threadId: 'thread-1',
        queuedId: 'q-1',
        libraryId: 'lib-1',
      });
      outbox.save({
        requestId: 'req-2',
        chatId: 'chat-1',
        fingerprint: 'fp-2',
        phase: 'queued',
        threadId: 'thread-1',
        queuedId: 'q-2',
        libraryId: 'lib-1',
      });
      expect(outbox.releasedCandidates()).toHaveLength(2);
      outbox.markSent?.('chat-1', 'req-1');
      expect(outbox.get('req-1')?.phase).toBe('sent');
      expect(outbox.releasedCandidates().map((row) => row.requestId)).toEqual(['req-2']);
      outbox.retireMissing?.('chat-1', new Set());
      expect(outbox.releasedCandidates()).toHaveLength(0);
    } finally {
      outbox.close();
    }
  });

  it('does not advance live-text cursor on nested subagent events while turnId is unset', () => {
    const tracker = createLiveAssistantText('thr-1');
    const nested = tracker.accept({
      threadId: 'thr-1',
      type: 'turn/started',
      seq: 20,
      scope: { kind: 'turn', turnId: 'subturn-1' },
      data: { parentToolCallId: 'call-1' },
    });
    expect(nested).toBe(false);
    expect(tracker.cursor).toBeUndefined();

    const root = tracker.accept({
      threadId: 'thr-1',
      type: 'turn/started',
      seq: 18,
      scope: { kind: 'turn', turnId: 'root-turn-1' },
      data: {},
    });
    expect(root).toBe(false);
    expect(tracker.cursor).toBe(18);
  });

  it('syncs metadata on configure/rename and allows configure on adoptable empty chats', async () => {
    const syncChat = vi.fn(async () => undefined);
    const update = vi.fn(async () => ({
      id: 'thr-1',
      projectId: 'proj-1',
      providerId: 'codex',
      title: 'Title',
      createdAt: 1,
      updatedAt: 2,
      status: 'idle',
      visibility: 'visible',
    }));
    const binding: BbChatBinding = {
      chat_id: 'chat-bound',
      thread_id: 'thr-1',
      project_id: 'proj-1',
      host_id: 'host-1',
      provider_id: 'codex',
      scope: { kind: 'all' },
      scope_revision: 'rev-1',
      archived_at_ms: null,
      title: 'Old',
      model: null,
      library_id: 'lib-1',
    };
    const bindings: BbChatBindings = {
      find: async (id) => (id === 'chat-bound' ? binding : null),
      adoption: async (id) => (id === 'chat-adopt' ? { title: 'Finding chat', scope: { kind: 'all' } } : null),
      list: async () => [binding],
      bind: async () => binding,
      authorize: async () => undefined,
      dispatched: async () => undefined,
      archive: async () => undefined,
      restore: async () => undefined,
      syncChat,
      resolveSources: async () => [],
    };
    const dir = mkdtempSync(join(tmpdir(), 'skaz-svc-'));
    tempDirs.push(dir);
    const outbox = openBbChatOutbox(join(dir, 'outbox.db'));
    try {
      const svc = createBbChatService({
        bindings,
        outbox,
        getSession: () => ({
          hostId: 'host-1',
          projectId: 'proj-1',
          libraryId: 'lib-1',
          workspace: dir,
          client: { threads: { update } } as never,
        }),
      });
      const resAdopt = await svc.dispatch({ op: 'configure', chatId: 'chat-adopt', model: 'gpt-5', reasoning: 'high' });
      expect(resAdopt).toEqual({ kind: 'done' });
      expect(syncChat).toHaveBeenCalledWith('chat-adopt', { configure: true, model: 'gpt-5', reasoning: 'high' });

      await svc.dispatch({ op: 'configure', chatId: 'chat-bound', model: 'gpt-5', reasoning: 'medium' });
      await svc.dispatch({ op: 'rename', chatId: 'chat-bound', title: 'New Name' });
      expect(syncChat).toHaveBeenCalledWith('chat-bound', { configure: true, model: 'gpt-5', reasoning: 'medium' });
      expect(syncChat).toHaveBeenCalledWith('chat-bound', { title: 'New Name' });
    } finally {
      outbox.close();
    }
  });
});
