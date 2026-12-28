import { describe, expect, it, vi } from 'vitest';
import { bbChatContent } from '../content';
import { fake } from './fakes';

const session = { libraryId: 'lib', projectId: 'project', hostId: 'host' };
const binding = { library_id: 'lib', project_id: 'project', host_id: 'host', chat_id: 'chat', thread_id: 'thread', provider_id: 'codex' };
const message = (id: string, seq: number, role: 'user' | 'assistant', text: string, extra = {}) => ({
  id, seq, role, created_at: '2026-12-10T11:00:00Z', engine: 'codex', model: null, state: 'done',
  parts: [{ type: 'text', text }], input: null, saved_page_id: null, failure: null, ...extra,
});

async function exported(messages: Array<unknown>) {
  const page = { kind: 'snapshot', source: 'bb', archived: false, older: null,
    chat: { id: 'chat', title: 'Чат', messages, cursor: 3 } };
  const request = vi.fn().mockResolvedValueOnce(binding)
    .mockResolvedValueOnce({ format: 'markdown', content: 'x', file_name: 'c.md', scope_revision: 'a'.repeat(64) });
  await bbChatContent(fake({ op: 'export', chatId: 'chat', format: 'markdown' }),
    async () => fake(page), fake({ request }), { getSession: () => session });
  return JSON.stringify(request.mock.calls[1]?.[2].messages);
}

describe('export of a BB chat keeps what the person sees', () => {
  it('keeps the quote and the attached file name of a question', async () => {
    const out = await exported([
      message('q', 1, 'user', 'Что это значит?', {
        bbFiles: [{ id: 'file-1', name: 'Договор.pdf' }],
        input: { text: 'Что это значит?', mentions: [], attachments: ['file-1'],
          quotes: [{ source: 'material', id: 'm', text: 'штраф 10 процентов' }] },
      }),
      message('a', 2, 'assistant', 'Ответ'),
    ]);
    expect(out).toContain('Договор.pdf');
    expect(out).toContain('штраф 10 процентов');
  });

  it('keeps a stopped answer with its mark', async () => {
    const out = await exported([
      message('q', 1, 'user', 'Вопрос'),
      message('a', 2, 'assistant', 'Половина ответа', { state: 'cancelled' }),
    ]);
    expect(out).toContain('Половина ответа');
  });
});
