// @vitest-environment node
import { expect, it, vi } from 'vitest';
import type { BbChatBinding } from '../chatBindings';
import { createProductBbChatService } from '../chatProduct';
import { createBbChatService } from '../chatService';
import { fake } from './fakes';

vi.mock(import('../chatService'), async importOriginal => ({ ...await importOriginal(), createBbChatService: vi.fn() }));
const unsupported = () => { throw new Error('Unexpected native call'); };
const other: BbChatBinding = { chat_id: 'other', thread_id: 'other-thread', host_id: 'host', project_id: 'project', provider_id: 'codex',
  scope: { kind: 'all' }, scope_revision: 'one', archived_at_ms: null, title: 'Other', model: null, library_id: 'lib' };

it.each([
  ['an emoji on the edge', 'ф'.repeat(3999) + '🙂' + 'ф'.repeat(50)],
  ['a family emoji on the edge', 'ф'.repeat(3996) + '👩‍👩‍👧' + 'ф'.repeat(50)],
  ['a rare letter on the edge', 'ф'.repeat(3999) + '𝒳' + 'ф'.repeat(50)],
])('cuts a long answer of another chat between whole characters: %s', async (_name, text) => {
  const request = vi.fn().mockImplementation(async (_method: string, path: string) => path.endsWith('/bindings/other') ? other
    : { sources: [], requires_visual: false, can_text_only: false });
  const threads = {
    spawn: unsupported, send: unsupported, list: unsupported, search: unsupported, defaultExecutionOptions: unsupported,
    update: unsupported, stop: unsupported, retry: unsupported, pin: unsupported, unpin: unsupported,
    markRead: unsupported, interactions: { list: unsupported },
    queuedMessages: { list: unsupported, update: unsupported, send: unsupported, delete: unsupported },
    get: async ({ threadId }: { threadId: string }) => ({ id: threadId, projectId: 'project', providerId: 'codex' }),
    timeline: async ({ threadId }: { threadId: string }) => ({ maxSeq: 8, timelinePage: { olderCursor: null }, rows: [
      { threadId, kind: 'conversation', role: 'assistant', turnId: 't', id: 'answer', text, createdAt: 2, sourceSeqStart: 4, sourceSeqEnd: 5 }] }),
    events: { list: async ({ threadId }: { threadId: string }) => [{ threadId, seq: 6, type: 'turn/completed',
      scope: { kind: 'turn', turnId: 't' }, data: { status: 'completed' } }] },
  };
  const getSession = vi.fn().mockReturnValue({ client: { threads }, hostId: 'host', projectId: 'project', libraryId: 'lib' });
  const service = createProductBbChatService({ backend: { request }, bootstrap: { getSession }, journalPath: ':memory:' });
  try {
    const preview = vi.mocked(createBbChatService).mock.calls.at(-1)![0].bindings.preview!;
    await preview({ op: 'previewSources', scope: { kind: 'all' }, context: {}, input: { text: 'Compare',
      mentions: [{ id: 'other', type: 'chat', title: 'Other' }], quotes: [], attachments: [] } });
    const body = fake<{ chat_context: Array<{ truncated: boolean; messages: Array<{ text: string }> }> }>(request.mock.calls.at(-1)![2]);
    const shared = body.chat_context[0]!;
    const sent = shared.messages[0]!.text;
    expect(shared.truncated).toBe(true);
    expect(sent.length).toBeLessThanOrEqual(4000);
    expect(sent.length).toBeGreaterThan(3900);
    expect(new TextDecoder().decode(new TextEncoder().encode(sent))).toBe(sent);
  } finally { await service.close(); }
});
