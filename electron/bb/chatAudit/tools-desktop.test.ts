// @vitest-environment node

import { expect, it, vi } from 'vitest';
import { readChatPlan } from '../chatPlan';
import { createBbCapabilities } from '../interactions';
import type { BbCapabilitySdk } from '../interactions';
import { createProductBbCapabilities } from '../productCapabilities';
import type { ChatSdkTimeline, BbChatSdk } from '../chatSdk';
import { displayMediaGrant, isTrustedMediaCheck, isTrustedMediaRequest } from '../../../electron/permissionPolicy';
import { fake } from './fakes';

vi.mock('../artifacts', () => ({ saveWorkspaceArtifact: vi.fn() }));

const chatId = 'chat-audit';
const threadId = 'thread-audit';
const providerId = 'codex';
const projectId = 'project-audit';

it('gives only the trusted renderer audio permission and keeps loopback distinct', () => {
  const url = 'http://127.0.0.1:5555/renderer';
  const origin = 'http://127.0.0.1:5555';
  const audio = { permission: 'media', fromTrustedWebContents: true, requestingUrl: url, mediaTypes: ['audio'] };
  expect(isTrustedMediaRequest(audio, url)).toBe(true);
  expect(isTrustedMediaRequest({ ...audio, requestingUrl: undefined }, url)).toBe(false);
  expect(isTrustedMediaRequest({ ...audio, fromTrustedWebContents: false }, url)).toBe(false);
  expect(isTrustedMediaRequest({ ...audio, mediaTypes: ['audio', 'video'] }, url)).toBe(false);
  expect(isTrustedMediaRequest({ ...audio, mediaTypes: undefined }, url)).toBe(false);
  const check = { permission: 'media', fromTrustedWebContents: true, requestingOrigin: origin,
    isMainFrame: true, mediaType: 'audio' };
  expect(isTrustedMediaCheck(check, origin)).toBe(true);
  expect(isTrustedMediaCheck({ ...check, isMainFrame: false }, origin)).toBe(false);
  expect(isTrustedMediaCheck({ ...check, requestingOrigin: 'https://example.invalid' }, origin)).toBe(false);
  const display = { fromTrustedFrame: true, securityOrigin: origin, audioRequested: true, videoRequested: false };
  expect(displayMediaGrant(display, origin)).toEqual({ audio: 'loopback' });
  expect(displayMediaGrant({ ...display, videoRequested: true }, origin)).toBeNull();
});

it('does not re-read the same old plan events on an unchanged timeline', async () => {
  const turnId = 'the-turn';
  const planEvent = {
    threadId, type: 'item/completed', scope: { kind: 'turn', turnId },
    createdAt: 1200, seq: 20, data: { item: { type: 'planSteps', steps: [{ step: 'Проверить / Check', status: 'completed' }] } },
  };
  const rows = Array.from({ length: 829 }, (_, i) => ({
    ...planEvent, seq: 21 + i, data: { item: { type: 'agentMessage' } },
  })).concat([planEvent]).sort((one, two) => two.seq - one.seq);
  const list = vi.fn(async ({ beforeSeq, limit }: { beforeSeq: number; limit: number }) =>
    rows.filter((row) => row.seq < beforeSeq).slice(0, limit));
  const events = fake<BbChatSdk['threads']['events']>({ list });
  const timeline: ChatSdkTimeline = { rows: [{
    threadId, turnId, kind: 'conversation', role: 'assistant', id: 'reply', text: 'Готово.',
    sourceSeqStart: 849, sourceSeqEnd: 850, createdAt: 1800,
  }], maxSeq: 850, timelinePage: { olderCursor: null } };
  const history: NonNullable<Parameters<typeof readChatPlan>[5]> = new Map();
  const first = await readChatPlan({ events }, threadId, timeline, 'opencode', false, history);
  const firstCalls = list.mock.calls.length;
  const second = await readChatPlan({ events }, threadId, timeline, 'opencode', false, history);
  const secondCalls = list.mock.calls.length - firstCalls;
  expect(first?.steps[0]?.text).toBe('Проверить / Check');
  expect(second).toEqual(first);
  expect(secondCalls).toBe(0);
});

it('shares the permission and connection reads across pending requests for the same app', async () => {
  const connection = 'ext-0123456789ab';
  const pending = Array.from({ length: 5 }, (_, i) => ({
    id: 'approval-' + i, threadId, providerId, status: 'pending', turnId: 'turn-audit',
    payload: { kind: 'provider-codex/mcp-elicitation', data: {
      kind: 'tool_approval', serverName: 'skaz', toolName: 'skaz_mcp_call',
      params: [{ name: 'connection_id', value: connection }, { name: 'tool', value: 'list_notes' }],
    } },
  }));
  const list = vi.fn(async () => pending);
  const sdk = fake<BbCapabilitySdk>({ threads: { interactions: { list }, events: { list: vi.fn(async () => []) } } });
  const toolGrants = vi.fn(async () => ({ keys: [], productCount: 0 }));
  const connectionName = vi.fn(async () => 'Audit app');
  const run = createBbCapabilities({
    assertSession() {}, getClient: () => sdk, toolGrants,
    async resolveBinding() { return { threadId, projectId, providerId, environmentId: null, archived: false }; },
    product: { async list() { return []; }, async decide() {}, async undo() {}, connectionName,
      async answer() { return { kind: 'ok' }; } },
    skills: { async isHumanizerEnabled() { return false; }, async setHumanizerEnabled() {} },
  });
  for (let i = 0; i < 2; i++) {
    const result = await run({ op: 'interactions.list', chatId });
    expect(result).toMatchObject({ kind: 'interactions', interactions: pending.map(({ id }) => ({ id, detail: 'Audit app · list_notes' })) });
  }
  expect([toolGrants.mock.calls.length, connectionName.mock.calls.length]).toEqual([2, 2]);
});

it('allows another explicit consent click after the first request failed before delivery', async () => {
  const interactionId = 'q-study-aaaa';
  const thread = { id: threadId, projectId, providerId, archivedAt: null, visibility: 'visible', deletedAt: null };
  const getSession = vi.fn().mockReturnValue({
    hostId: 'host', libraryId: 'library', projectId,
    client: { threads: { get: vi.fn().mockResolvedValue(thread), interactions: {} } },
  });
  const consent = { id: interactionId, kind: 'question', title: 'Ваш выбор', purpose: 'study_consent',
    status: 'pending', late: false, requestId: 'turn-one',
    questions: [{ id: interactionId, prompt: 'Ваш выбор', multiSelect: false, allowFreeText: false, options: [
      { value: '0', label: 'Я согласен' }, { value: '1', label: 'Отмена' },
    ] }] };
  const send = vi.fn<() => Promise<{ kind: string }>>().mockRejectedValueOnce(new Error('Local backend unavailable before delivery'))
    .mockResolvedValue({ kind: 'ok' });
  const request = vi.fn(async (method: string, path: string) => {
    if (method === 'POST') { return send(); }
    if (path.endsWith('/bindings/' + chatId)) {
      return { chat_id: chatId, project_id: projectId, thread_id: threadId, provider_id: providerId,
        host_id: 'host', library_id: 'library', archived_at_ms: null };
    }
    return { interactions: [consent] };
  });
  const run = createProductBbCapabilities({ bootstrap: { getSession }, backend: fake({ request }) });
  const click = { op: 'product.answer', chatId, interactionId, optionIndex: 0 };
  await expect(run(click)).rejects.toThrow('unavailable before delivery');
  const retry = await Promise.allSettled([run(click)]);
  expect(retry[0]).toEqual({ status: 'fulfilled', value: { kind: 'ok' } });
});
