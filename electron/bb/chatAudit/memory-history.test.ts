// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { createBbChatHistory } from '../chatHistory';

it('does not reread a chat whose last answer was stopped on every wake', async () => {
  vi.useFakeTimers();
  const session = { libraryId: 'lib', projectId: 'project', hostId: 'host' };
  const ids = { project_id: 'project', host_id: 'host', provider_id: 'codex' };
  // Сервер продолжает отдавать чат: последний вопрос без ответа младше суток (chats/history.close_unanswered).
  const request = vi.fn().mockImplementation(async (method: string, path: string) => {
    if (method === 'GET' && path.endsWith('/history')) { return { chats: [{ chat_id: 'one', request_ids: ['r-1'], whole: false }] }; }
    if (method === 'GET') { return { chat_id: 'one', thread_id: 't', library_id: 'lib', ...ids }; }
    return undefined;
  });
  const read = vi.fn().mockResolvedValue({ kind: 'snapshot', source: 'bb', archived: false, older: null,
    chat: { id: 'one', messages: [{ id: 'q', seq: 1, role: 'user', bbRequestId: 'r-1', parts: [{ type: 'text', text: 'x' }] }] } });
  const history = createBbChatHistory({ backend: { request }, read, delayMs: 15_000, gapMs: 250,
    bootstrap: { getSession: () => session, onSessionChanged: () => () => undefined } });
  await vi.advanceTimersByTimeAsync(20_000);
  for (let i = 0; i < 10; i++) { history.wake(); await vi.advanceTimersByTimeAsync(20_000); }
  await history.stop();
  vi.useRealTimers();
  expect(read.mock.calls.length).toBe(1);
});
