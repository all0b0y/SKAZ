// @vitest-environment node
// Найдено живой проверкой 28 декабря: OpenCode закончил ход словом «failed» без причины, а причину назвал в строке
// ленты. Окно писало «The agent could not complete this turn» вместо просьбы войти заново.
import { expect, it } from 'vitest';
import { fake } from './fakes';
import { readChatReceipts } from '../chatReceipts';
import { projectChatRows } from '../chatTimeline';
import type { KbFailure } from '../../../frontend/src/api/kb/types.gen';

const row = { id: 'thread:error:4', turnId: 'turn', threadId: 'thread', sourceSeqStart: 4, sourceSeqEnd: 4, createdAt: 10,
  kind: 'system', systemKind: 'error', title: 'Provider error' };

interface Completed { error?: { message: string } | null }

async function shown(detail: string, completed: Completed) {
  const scope = { kind: 'turn', turnId: 'turn' };
  const events = [
    { type: 'turn/completed', threadId: 'thread', seq: 5, createdAt: 11, scope, data: { status: 'failed', ...completed } },
    { type: 'turn/started', threadId: 'thread', seq: 2, createdAt: 2, scope, data: { clientRequestId: 'one' } },
    { type: 'client/turn/requested', threadId: 'thread', seq: 1, createdAt: 1, data: { requestId: 'one', input: [] } },
  ];
  const threads = { events: { list: async () => events } };
  const timeline = { rows: [{ ...row, detail }], maxSeq: 5, timelinePage: { olderCursor: null } };
  const failures = new Map<string, KbFailure>();
  const receipts = await readChatReceipts(fake(threads), 'thread', timeline, failures);
  const [message] = await projectChatRows(timeline.rows, { engine: 'opencode', threadId: 'thread', model: null, live: false,
    resolveSources: async () => [], turnOutcomes: receipts.outcomes, failures });
  return message?.failure;
}

it.each([
  ['Authentication required: provider authentication required: {}', 'auth'],
  ['429 Too Many Requests', 'limit'],
  ['connection lost', 'network'],
  ['something odd', 'other'],
])('ход закончился без причины, её называет строка ошибки: %s', async (detail, kind) => {
  expect((await shown(detail, {}))?.kind).toBe(kind);
  expect((await shown(detail, { error: null }))?.kind).toBe(kind);
});

it('названная в конце хода причина по-прежнему важнее строки', async () => {
  expect((await shown('connection lost', { error: { message: '401 Unauthorized' } }))?.kind).toBe('auth');
});
