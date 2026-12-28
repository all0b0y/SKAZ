// @vitest-environment node
// Метка сжатия доходит до /compose, а без сжатия поля нет.
import { expect, it, vi } from 'vitest';
import { createProductBbChatService } from '../chatProduct';
import { createBbChatService } from '../chatService';
import { fake } from './fakes';

vi.mock('../chatService', async original => ({ ...await original<object>(), createBbChatService: vi.fn(() => ({ dispatch: vi.fn(), close: vi.fn() })) }));
const binding = { chat_id: 'chat', thread_id: 'thread', project_id: 'project', host_id: 'host', provider_id: 'codex', scope: { kind: 'all' }, scope_revision: 'one',
  title: 'Тема', library_id: 'library', model: null, archived_at_ms: null };

it('passes the mark of a compaction to the server', async () => {
  const request = vi.fn().mockResolvedValue({ text: 'Notes' });
  const service = createProductBbChatService({ backend: { request }, bootstrap: { getSession: () => undefined }, journalPath: ':memory:' });
  try {
    const compose = vi.mocked(createBbChatService).mock.calls.at(-1)![0].bindings.compose!;
    const input = { text: 'Вопрос', mentions: [], quotes: [], attachments: [] };
    await compose(fake(binding), fake({ op: 'send', requestId: 'r', input, context: {} }), { contextReset: true });
    expect(request).toHaveBeenLastCalledWith('POST', '/kb/internal/bb/compose', expect.objectContaining({ context_reset: true }));
    for (const options of [undefined, {}, { contextReset: false }]) {
      await compose(fake(binding), fake({ op: 'send', requestId: 'r', input, context: {} }), options);
      expect(request.mock.calls.at(-1)![2]).not.toHaveProperty('context_reset');
    }
  } finally { await service.close(); }
});
