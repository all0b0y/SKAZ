// @vitest-environment node

import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import type { BbChatScope, BbChatSend } from '../../frontend/src/api/bbChat';
import type { BbChatBinding, BbChatBindings } from './chatBindings';
import { openBbChatOutbox } from './chatOutbox';
import { createBbChatService } from './chatService';
import type { BbChatSdk, ChatSdkPrompt, ChatSdkQueueItem, ChatSdkThread } from './chatSdk';

let closeLedger: (() => void) | undefined;
afterEach(() => { closeLedger?.(); });

const unsupported = async (): Promise<never> => { throw new Error('Unexpected SDK call'); };

interface AdoptionFixture { row: { chatId: string; scope: BbChatScope; title: string } | null }

function setup() {
  const trace: Array<string> = [];
  const scenarios = { grantUnavailable: false, loseRelease: false, loseBeforeRelease: false };
  const thread: ChatSdkThread = {
    id: 'hidden-native-thread', projectId: 'project', providerId: 'acp-hermes-agent', title: null,
    status: 'pending', createdAt: 1, updatedAt: 1, pinnedAt: null,
  };
  let queue: ChatSdkQueueItem | undefined;
  let eventData: { input: Array<ChatSdkPrompt> } | undefined;
  let binding: BbChatBinding | null = null;
  const adoption: AdoptionFixture = { row: null };
  const threads: BbChatSdk['threads'] = {
    defaultExecutionOptions: unsupported, search: unsupported, send: unsupported,
    fork: unsupported, markRead: unsupported, pin: unsupported, retry: unsupported,
    stop: unsupported, timeline: unsupported, unpin: unsupported,
    async spawn(options) {
      trace.push('reserve');
      expect(options.sendAt).toBeGreaterThan(Date.now());
      expect(options.visibility).toBe('hidden');
      expect(options.permissionMode).toBe('accept-edits');
      queue = { id: 'row', content: options.input, sendAt: options.sendAt, updatedAt: 1, createdAt: 1 };
      thread.title = options.title;
      return thread;
    },
    async list() { return [thread]; },
    async get() { return thread; },
    async update() { trace.push('visible'); return thread; },
    events: { async list() { return eventData ? [{ type: 'client/turn/requested', data: eventData }] : []; } },
    queuedMessages: {
      send: unsupported, delete: unsupported,
      async list() { return queue ? [queue] : []; },
      async update(options) {
        trace.push('release');
        expect(options.expectedUpdatedAt).toBe(queue?.updatedAt);
        if (scenarios.loseBeforeRelease) { throw new Error('Connection failed before write'); }
        if (scenarios.loseRelease) {
          eventData = { input: options.input };
          queue = undefined;
          throw new Error('Lost release reply');
        }
        queue = { id: 'row', content: options.input, sendAt: options.sendAt ?? null, updatedAt: 2, createdAt: 1 };
        return queue;
      },
    },
  };
  const outbox = openBbChatOutbox(':memory:');
  closeLedger = outbox.close;
  const bindings: BbChatBindings = {
    async bind(input) { trace.push('bind'); return binding = { ...input, scope_revision: '1', archived_at_ms: null, library_id: 'lib', model: null }; },
    async find(id) { return binding?.chat_id === id ? binding : null; },
    async list() { return binding ? [binding] : []; },
    async adoption(chatId) {
      if (adoption.row?.chatId !== chatId) { return null; }
      return { scope: adoption.row.scope, title: adoption.row.title };
    },
    async authorize() {
      trace.push('grant');
      if (scenarios.grantUnavailable) { throw new Error('Unavailable'); }
    },
    async archive() {}, async restore() {}, async resolveSources() { return []; },
  };
  const service = createBbChatService({ bindings, outbox, getSession: () => ({
    client: { threads }, hostId: 'host', projectId: 'project', workspace: '/skaz-private',
  }) });
  const request: BbChatSend = { op: 'send', requestId: randomUUID(), providerId: 'acp-hermes-agent', scope: { kind: 'all' }, context: {},
    input: { text: 'Check the material', mentions: [], quotes: [], attachments: [] } };
  return { ...service, request, trace, scenarios, adoption, threads, binding: () => binding };
}

describe('C5 trusted send', () => {
  it('exports only assistant rows with exact completed evidence and preserves interrupted questions', async () => {
    const { dispatch, snapshotForContent, request, threads } = setup();
    const started = await dispatch(request);
    expect(started.kind).toBe('sent');
    if (started.kind !== 'sent') { throw new Error('Expected chat reservation.'); }
    const row = { kind: 'conversation', createdAt: 1000 };
    threads.timeline = async () => ({ rows: [
      { ...row, turnId: 'interrupted', id: 'u-interrupted', role: 'user', initiator: 'user', sourceSeqStart: 2,
        text: 'This question still belongs in the conversation.' },
      { ...row, turnId: 'interrupted', id: 'partial', role: 'assistant', sourceSeqStart: 3, text: 'Partial fragment.' },
      { ...row, turnId: 'completed', id: 'answer', role: 'assistant', sourceSeqStart: 6, text: 'Final answer.' },
      { ...row, turnId: 'unknown', id: 'unknown', role: 'assistant', sourceSeqStart: 9, text: 'No completion proof.' },
    ], maxSeq: 12, timelinePage: { olderCursor: null } });
    threads.events.list = async (query) => {
      expect(query).toEqual({ threadId: 'hidden-native-thread', order: 'desc', types: ['turn/completed'],
        afterSeq: 2, beforeSeq: 13, limit: 100 });
      return [
        { type: 'turn/completed', threadId: 'other-thread', seq: 12,
          scope: { kind: 'turn', turnId: 'unknown' }, data: { status: 'completed' } },
        { type: 'turn/completed', threadId: query.threadId, seq: 8,
          scope: { kind: 'turn', turnId: 'completed' }, data: { status: 'completed' } },
        { type: 'turn/completed', threadId: query.threadId, seq: 4,
          scope: { kind: 'turn', turnId: 'interrupted' }, data: { status: 'interrupted' } },
      ];
    };
    const result = await snapshotForContent({ op: 'snapshot', chatId: started.chatId });
    expect(result).toMatchObject({ kind: 'snapshot', chat: { messages: [
      { id: 'u-interrupted', role: 'user' }, { id: 'answer', role: 'assistant', state: 'done' },
    ] } });
  });

  it('adopts only the approved shell ID and uses its server-owned finding scope', async () => {
    const { dispatch, request, trace, adoption, binding } = setup();
    const forgedScope = { kind: 'finding', finding_id: 'fake' } as const;
    expect(await dispatch({ ...request, requestId: randomUUID(), scope: forgedScope }))
      .toMatchObject({ kind: 'error', code: 'BB_SCOPE_REQUIRED' });
    expect(trace).toEqual([]);

    const approved = { chatId: 'trusted-shell', title: 'Discussion', scope: { kind: 'finding', finding_id: 'trusted' } } as const;
    adoption.row = approved;
    expect(await dispatch({ op: 'snapshot', chatId: approved.chatId })).toEqual({ kind: 'adoptable', ...approved });
    expect(await dispatch({ ...request, chatId: approved.chatId, scope: forgedScope }))
      .toMatchObject({ kind: 'sent', chatId: approved.chatId, delivery: 'queued' });
    expect(binding()).toMatchObject({ chat_id: approved.chatId, scope: approved.scope, title: approved.title });
  });


  it('requires explicit provider selection before creating a new native chat', async () => {
    const { dispatch, request, trace } = setup();
    expect(await dispatch({ ...request, providerId: undefined }))
      .toMatchObject({ kind: 'error', code: 'BB_PROVIDER_REQUIRED' });
    expect(trace).toEqual([]);
  });

  it('shares the in-flight reservation and writes the exact prompt only after the grant', async () => {
    const { dispatch, request, trace } = setup();
    const [a, b] = await Promise.all([dispatch(request), dispatch(request)]);
    expect(a).toMatchObject({ kind: 'sent', delivery: 'queued' });
    expect(b).toEqual(a);
    expect(trace).toEqual(['reserve', 'bind', 'grant', 'visible', 'release']);
  });

  it('holds a failed grant before releasing the same reservation on explicit retry', async () => {
    const { dispatch, request, trace, scenarios } = setup();
    scenarios.grantUnavailable = true;
    expect(await dispatch(request)).toMatchObject({ kind: 'error', retainRequestId: true });
    expect(trace).toEqual(['reserve', 'bind', 'grant']);
    scenarios.grantUnavailable = false;
    expect(await dispatch(request)).toMatchObject({ kind: 'sent', delivery: 'queued' });
    expect(trace).toEqual(['reserve', 'bind', 'grant', 'grant', 'visible', 'release']);
  });

  it('recovers a consumed queue row using the exact persisted native receipt', async () => {
    const { dispatch, request, trace, scenarios } = setup();
    scenarios.loseRelease = true;
    expect(await dispatch(request)).toMatchObject({ kind: 'sent', delivery: 'uncertain' });
    expect(await dispatch(request)).toMatchObject({ kind: 'sent', delivery: 'sent' });
    expect(trace.filter((item) => item === 'release')).toHaveLength(1);
  });

  it('reuses the still-held CAS row when the release never reached BB', async () => {
    const { dispatch, request, trace, scenarios } = setup();
    scenarios.loseBeforeRelease = true;
    expect(await dispatch(request)).toMatchObject({ kind: 'sent', delivery: 'uncertain' });
    scenarios.loseBeforeRelease = false;
    expect(await dispatch(request)).toMatchObject({ kind: 'sent', delivery: 'queued' });
    expect(trace.filter((item) => item === 'reserve')).toHaveLength(1);
  });
});
