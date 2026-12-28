// @vitest-environment node

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BbChatBinding, BbChatBindings } from './chatBindings';
import { record } from './capabilityValues';
import type { CapabilityObject } from './capabilityValues';
import { createLiveAssistantText } from './chatLiveText';
import { openBbChatOutbox } from './chatOutbox';
import { createProductBbChatService } from './chatProduct';
import { createProductBbCapabilities } from './productCapabilities';
import { createBbProviders } from './providers';
import { createBbChatService } from './chatService';
import { isPlanCall } from './chatTimeline';
import { libraryAction, normalizeSkazToolName } from './materialActivity';

const unsupported = async (): Promise<never> => { throw new Error('Unexpected SDK call'); };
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
    expect(isPlanCall({ kind: 'work', workKind: 'tool', toolName: 'skaz_skaz_plan' })).toBe(true);
    expect(isPlanCall({ kind: 'work', workKind: 'tool', toolName: 'mcp__editor_skaz_01234567__skaz_plan' })).toBe(true);
  });

  it('marks only acknowledged queued outbox rows as sent', () => {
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
      expect(outbox.get('req-2')?.phase).toBe('uncertain');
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
      const client = { threads: { update } };
      const svc = createBbChatService({
        bindings,
        outbox,
        getSession: vi.fn().mockReturnValue({
          hostId: 'host-1',
          projectId: 'proj-1',
          libraryId: 'lib-1',
          workspace: dir,
          client,
        }),
      });
      const resAdopt = await svc.dispatch({ op: 'configure', chatId: 'chat-adopt', model: 'gpt-5', reasoning: 'high' });
      expect(resAdopt).toEqual({ kind: 'done' });
      expect(syncChat).toHaveBeenCalledWith('chat-adopt', { configure: true, model: 'gpt-5', effort: 'high' });

      await svc.dispatch({ op: 'configure', chatId: 'chat-bound', model: 'gpt-5', reasoning: 'medium' });
      await svc.dispatch({ op: 'rename', chatId: 'chat-bound', title: 'New Name' });
      expect(syncChat).toHaveBeenCalledWith('chat-bound', { configure: true, model: 'gpt-5', effort: 'medium', provider_id: 'codex' });
      expect(syncChat).toHaveBeenCalledWith('chat-bound', { title: 'New Name' });
    } finally {
      outbox.close();
    }
  });

  it('recovers from BB_ACTIVATION_ACTIVE by rotating request id with replace_active when idle', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'skaz-prod-act-'));
    tempDirs.push(dir);
    const { BbBackendError } = await import('./backend');
    const calls: Array<CapabilityObject> = [];
    const binding: BbChatBinding = {
      chat_id: 'chat-rec',
      thread_id: 'thr-rec',
      project_id: 'proj-1',
      host_id: 'host-1',
      provider_id: 'codex',
      scope: { kind: 'all' },
      scope_revision: 'rev-1',
      archived_at_ms: null,
      title: 'Chat',
      model: null,
      library_id: 'lib-1',
    };
    const backend = {
      request: vi.fn().mockImplementation(async (method: string, path: string, body?: unknown) => {
        if (method === 'GET' && path.endsWith('/bindings/chat-rec')) {
          return binding;
        }
        if (method === 'POST' && path.endsWith('/compose')) {
          expect(record(body)?.defer_profile).toBe(true);
          return { text: '' };
        }
        if (method === 'POST' && path.endsWith('/check-dispatch')) {
          expect(record(body)).toMatchObject({request_id: 'req-send-1', release_profile: true});
          expect(calls).toHaveLength(2);
          return { text: '<reply_check>Current rules</reply_check>' };
        }
        if (method === 'POST' && path.endsWith('/activate')) {
          const payload = record(body);
          if (!payload) { throw new Error('Missing activation request'); }
          if (payload.dispatch_message_id === undefined) {
            calls.push(payload);
            if (calls.length === 1) {
              throw new BbBackendError(409, 'BB_ACTIVATION_ACTIVE', 'active');
            }
          }
          return {
            binding,
            activation_id: 'act-new',
            port: 12_345,
            url: 'http://127.0.0.1:12345/kb/mcp/bb/thr-rec',
            expires_at_ms: Date.now() + 60_000,
            grant: 'g'.repeat(43),
            dispatch_key: 'd'.repeat(43),
            humanizer_enabled: false,
            instructions: '',
          };
        }
        return {};
      }),
    };
    let queue: {
      id: string;
      threadId: string;
      content: unknown;
      sendAt: number | null;
      updatedAt: number;
      createdAt: number;
    } | undefined;
    const thread = {
      id: 'thr-rec',
      projectId: 'proj-1',
      providerId: 'codex',
      title: 'Chat',
      status: 'idle',
      visibility: 'visible',
      createdAt: 1,
      updatedAt: 1,
      pinnedAt: null,
      archivedAt: null,
      deletedAt: null,
    };
    const session = {
      hostId: 'host-1',
      projectId: 'proj-1',
      libraryId: 'lib-1',
      workspace: dir,
      dataDir: dir,
      client: {
        threads: {
          spawn: unsupported,
          list: async () => [thread],
          search: async () => ({ active: { results: [] }, archived: { results: [] } }),
          defaultExecutionOptions: unsupported,
          timeline: unsupported,
          stop: async () => thread,
          retry: unsupported,
          pin: unsupported,
          unpin: unsupported,
          markRead: unsupported,
          get: async () => thread,
          update: async () => thread,
          send: async (opts: { input: unknown; sendAt?: number | null }) => {
            queue = {
              id: 'q-1',
              threadId: 'thr-rec',
              content: opts.input,
              sendAt: opts.sendAt ?? null,
              updatedAt: 1,
              createdAt: 1,
            };
            return { delivery: 'queued', queuedMessage: queue };
          },
          events: { list: async () => [] },
          interactions: { list: async () => [] },
          queuedMessages: {
            list: async () => (queue ? [queue] : []),
            update: async (opts: { queuedMessageId: string; input: unknown; sendAt?: number | null }) => {
              queue = {
                id: opts.queuedMessageId,
                threadId: 'thr-rec',
                content: opts.input,
                sendAt: opts.sendAt === undefined ? queue?.sendAt ?? null : opts.sendAt,
                updatedAt: 2,
                createdAt: 1,
              };
              return queue;
            },
            send: async () => ({ delivery: 'sent' }),
            delete: async () => ({}),
          },
        },
      },
    };
    const bootstrap = {
      getSession: vi.fn().mockReturnValue(session),
      whenReady: async () => undefined,
    };
    const svc = createProductBbChatService({
      bootstrap,
      backend,
      journalPath: join(dir, 'outbox.sqlite'),
    });
    try {
      const reply = await svc.dispatch({
        op: 'send',
        requestId: 'req-send-1',
        chatId: 'chat-rec',
        input: { text: 'hello', mentions: [], quotes: [], attachments: [] },
        context: {},
      });
      expect(reply, JSON.stringify(reply)).toMatchObject({ kind: 'sent', chatId: 'chat-rec' });
      expect(queue?.content).toContainEqual({
        type: 'text', visibility: 'agent-only', text: '<reply_check>Current rules</reply_check>',
      });
      expect(calls).toHaveLength(2);
      expect(calls[0]?.replace_active).toBeUndefined();
      expect(calls[1]?.replace_active).toBe(true);
      expect(calls[1]?.request_id).not.toBe(calls[0]?.request_id);
    } finally {
      await svc.close();
    }
  });

  it('parses mcp_call product interactions and calls onForget on provider forget', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'skaz-cap-'));
    tempDirs.push(dir);
    const session = {
      hostId: 'host-1',
      projectId: 'proj-1',
      libraryId: 'lib-1',
      workspace: dir,
      client: {
        threads: {
          get: async () => ({
            id: 'thr-1', projectId: 'proj-1', providerId: 'codex',
            visibility: 'visible', archivedAt: null, deletedAt: null, environmentId: null,
          }),
        },
      },
    };
    const caps = createProductBbCapabilities({
      bootstrap: { getSession: vi.fn().mockReturnValue(session) },
      backend: {
        request: vi.fn().mockImplementation(async (_method: string, path: string) => {
          if (path.includes('/bindings/')) {
            return {
              chat_id: 'chat-1', thread_id: 'thr-1', project_id: 'proj-1', host_id: 'host-1',
              provider_id: 'codex', library_id: 'lib-1', archived_at_ms: null,
            };
          }
          return {
            interactions: [{
              id: 'perm-mcp-1',
              kind: 'mcp_call',
              title: 'ping',
              detail: 'https://mcp.example.com/sse',
              status: 'pending',
              effect: null,
              decisions: ['allow', 'allow_chat', 'deny'],
              undoable: false,
            }],
          };
        }),
      },
    });
    const res = await caps({ op: 'product.list', chatId: 'chat-1' });
    expect(res).toMatchObject({
      kind: 'product',
      interactions: [{ id: 'perm-mcp-1', kind: 'mcp_call', title: 'ping', status: 'pending' }],
    });

    const onForget = vi.fn(async () => undefined);
    const providers = createBbProviders({
      getContext: () => undefined,
      terminalCwd: dir,
      profileDirectory: dir,
      onForget,
    });
    try {
      const forgot = await providers.dispatch({ action: 'forget' });
      expect(forgot).toEqual({ ok: true, action: 'forget' });
      expect(onForget).toHaveBeenCalledOnce();
    } finally {
      await providers.close();
    }
  });
});
