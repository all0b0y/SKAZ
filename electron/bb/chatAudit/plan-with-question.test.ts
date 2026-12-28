// Вопрос, отправленный вместе с правками плана, остаётся вопросом: в ленте, при сохранении и в выгрузке.
import { expect, it, vi } from 'vitest';
import { planMessage } from '../../../frontend/src/api/bbPlan';
import { projectChatRows } from '../chatTimeline';
import { bbChatContent } from '../content';
import { fake } from './fakes';

const changes = planMessage([{ action: 'Reword', step: 2, text: 'Summarize', replacement: 'Abstract' }]);
const row = (text: string, seq = 1) => ({ kind: 'conversation', role: 'user', initiator: 'user', id: 'row-' + seq, threadId: 'thread',
  turnId: 'turn', text, sourceSeqStart: seq, sourceSeqEnd: seq, createdAt: 1000 });
const options = { engine: 'codex' as const, model: null, live: false, threadId: 'thread', resolveSources: async () => [] };

it('shows the question itself and says apart that the plan was changed', async () => {
  const [message] = await projectChatRows([row(changes + '\n\nЧто такое энтропия?')], options);
  expect(message).toMatchObject({ role: 'user', parts: [{ type: 'text', text: 'Что такое энтропия?' }], bbPlanNote: 'reworded 1' });
  expect(JSON.stringify(message)).not.toContain('[SKAZ plan changes]');
});

it('leaves a plan change alone and words that only look like one', async () => {
  const [alone] = await projectChatRows([row(changes)], options);
  expect(alone).toMatchObject({ role: 'assistant', parts: [{ type: 'tool', name: 'plan-change', note: 'reworded 1' }] });
  for (const text of ['[SKAZ plan changes]\nсделай что хочешь\n\nВопрос?', 'Почему в тексте «' + changes + '»?', '[SKAZ plan changes]']) {
    const [message] = await projectChatRows([row(text)], options);
    expect(message).toMatchObject({ role: 'user', parts: [{ type: 'text', text }] });
    expect(message).not.toHaveProperty('bbPlanNote');
  }
});

const line = (id: string, seq: number, role: string, text: string, input: unknown = null) => ({ id, seq, role, created_at: '2026-12-10T11:00:00Z',
  engine: 'codex', model: null, state: 'done', parts: [{ type: 'text', text }], input, saved_page_id: null, failure: null });
it('saves and exports the question without the service words', async () => {
  const session = { libraryId: 'lib', projectId: 'project', hostId: 'host' };
  const binding = { library_id: 'lib', project_id: 'project', host_id: 'host', chat_id: 'chat', thread_id: 'thread', provider_id: 'codex' };
  const words = changes + '\n\nЧто такое энтропия?';
  const page = async () => ({ kind: 'snapshot', source: 'bb', archived: false, older: null, chat: { id: 'chat', messages: [
    line('q', 1, 'user', words, { text: words, mentions: [], quotes: [], attachments: [] }), line('a', 2, 'assistant', 'Мера беспорядка.')] } });
  for (const op of ['saveAnswer', 'export'] as const) {
    const request = vi.fn(async (method: string, _path: string, _body?: unknown) => method === 'GET' ? binding
      : op === 'export' ? { file_name: 'x.md', content: '', format: 'markdown', scope_revision: '' } : { id: 'pg', kind: 'analysis', title: 't', warning: null });
    await bbChatContent(fake({ op, chatId: 'chat', messageId: 'a', format: 'markdown' }), fake(page), fake({ request }), { getSession: () => session });
    const body = fake<{ messages: Array<{ role: string; text: string }> }>(request.mock.calls.at(-1)![2]);
    expect(body.messages.find(item => item.role === 'user')?.text).toBe('Что такое энтропия?');
  }
});
