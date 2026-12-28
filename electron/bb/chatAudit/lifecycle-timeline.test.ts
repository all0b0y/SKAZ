// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { readBbChatPage } from '../chatPages';
import { projectChatRows } from '../chatTimeline';
import { createBbChatHistory } from '../chatHistory';
import type { BbChatMessage } from '../../../frontend/src/api/bbChat';
import { fake } from './fakes';

const at = (seq: number) => ({ sourceSeqStart: seq, sourceSeqEnd: seq });
it('keeps the question reachable even when a single terminal turn has over 1500 nested rows', async () => {
  const threadId = 'thread';
  const turnId = 'turn';
  const location = { threadId, turnId, createdAt: 1 };
  const question = { ...location, ...at(1), id: 'question', kind: 'conversation', role: 'user', initiator: 'user',
    text: 'Вопрос в начале длинного хода' };
  const operations = Array.from({ length: 1500 }, (_, index) => ({ ...location, ...at(index + 2),
    id: 'work-' + index, kind: 'work', title: 'Read', operationKind: 'tool', status: 'completed' }));
  const reply = { ...location, ...at(1502), id: 'answer', kind: 'conversation', role: 'assistant', text: 'End of the same turn' };
  const timeline = vi.fn(async () => ({ rows: [{ ...location, id: turnId, kind: 'turn', status: 'completed',
    children: [question, ...operations, reply] }], maxSeq: 1503, timelinePage: { olderCursor: null } }));
  const page = await readBbChatPage({ timeline }, threadId);
  const messages = await projectChatRows(page.rows, { threadId, engine: 'codex', model: 'synthetic',
    live: false, resolveSources: async () => [] });
  expect(messages.some(message => message.role === 'assistant')).toBe(true);
  expect(messages.some(message => message.role === 'user') || page.timelinePage.olderCursor !== null).toBe(true);
});

function oldChats(total: number, broken: (id: string) => boolean = () => false) {
  const open = Array.from({ length: total }, (_, i) => `chat-${i}`);
  const saved = new Set<string>();
  const session = { libraryId: 'lib', projectId: 'project', hostId: 'host' };
  const lists: Array<string> = [];
  const request = vi.fn().mockImplementation(async (method: string, path: string, body: { chat_id: string }) => {
    if (method === 'POST') { saved.add(body.chat_id); return; }
    const url = new URL(path, 'http://127.0.0.1');
    if (url.pathname.endsWith('/history')) {
      lists.push(path);
      const skip = Number(url.searchParams.get('skip') ?? 0);
      return { chats: open.filter(id => !saved.has(id)).slice(skip, skip + 1000)
        .map(chat_id => ({ chat_id, request_ids: ['receipt'], whole: false })) };
    }
    const chat_id = url.pathname.split('/').at(-1);
    return { chat_id, thread_id: 'thread-' + chat_id, library_id: 'lib', project_id: 'project', host_id: 'host', provider_id: 'codex' };
  });
  const row: BbChatMessage = { id: 'answer', seq: 2, role: 'assistant', state: 'done', created_at: '2026-12-27T15:00:00Z',
    engine: 'codex', model: null, parts: [{ type: 'text', text: 'Found this answer' }], input: null, saved_page_id: null, failure: null,
    bbAssistant: { turnId: 'turn', requestId: 'receipt', fragments: [] } };
  const read = vi.fn().mockImplementation(async ({ chatId }) => {
    if (broken(chatId)) { return { kind: 'error', code: 'BB_THREAD_UNAVAILABLE', message: 'gone' }; }
    return { kind: 'snapshot', source: 'bb', archived: false, chat: { id: chatId, messages: [row] }, older: null };
  });
  const backfill = createBbChatHistory({ backend: { request }, read, delayMs: 15_000, gapMs: 250,
    bootstrap: { getSession: () => session, onSessionChanged: () => () => undefined } });
  return { saved, lists, read, backfill };
}

it('continues backfilling when a bounded list of old chats is processed without new activity', async () => {
  vi.useFakeTimers();
  const { saved, backfill } = oldChats(1001);
  try {
    await vi.advanceTimersByTimeAsync(600_000);
    expect(saved.size).toBe(1001);
  } finally { await backfill.stop(); vi.useRealTimers(); }
});

it('reaches an old chat behind a full list of chats that cannot be read', async () => {
  vi.useFakeTimers();
  const { saved, lists, read, backfill } = oldChats(1001, id => id !== 'chat-1000');
  try {
    await vi.advanceTimersByTimeAsync(900_000);
    expect([...saved]).toEqual(['chat-1000']);
    expect(read).toHaveBeenCalledTimes(1001);
    expect(lists.length).toBeLessThanOrEqual(4);
  } finally { await backfill.stop(); vi.useRealTimers(); }
});

it('asks for the list once when it was not full', async () => {
  vi.useFakeTimers();
  const { saved, lists, backfill } = oldChats(3);
  try {
    await vi.advanceTimersByTimeAsync(600_000);
    expect([saved.size, lists.length]).toEqual([3, 1]);
  } finally { await backfill.stop(); vi.useRealTimers(); }
});

it('keeps the final answer after a plan-only steering input accepted within the same turn', async () => {
  const { applyChatReceipts, readChatReceipts, receiptReference } = await import('../chatReceipts');
  const { planMessage } = await import('../../../frontend/src/api/bbPlan');
  const threadId = 'thread';
  const turnId = 'turn';
  const original = '206d5e2b-bfd4-496d-b6f5-d4f40dc46ecb';
  const plan = '6a7d63a3-16ed-434c-80b2-62848d64ab67';
  const planText = planMessage([{ action: 'Add', text: 'Check the units / Сверить единицы', after: null }]);
  const event = (type: string, seq: number, data: any) => ({ type, seq, data, threadId,
    scope: { kind: 'turn', turnId }, createdAt: 1000 + seq });
  const events = [event('client/turn/requested', 1, { requestId: 'native-user', input: [receiptReference(original)] }),
    event('turn/started', 2, { clientRequestId: 'native-user' }), event('turn/input/accepted', 3, { clientRequestId: 'native-user' }),
    event('client/turn/requested', 5, { requestId: 'native-plan', input: [receiptReference(plan)] }),
    event('turn/input/accepted', 6, { clientRequestId: 'native-plan' }), event('turn/completed', 9, { status: 'completed' })];
  const row = (seq: number, role: 'user' | 'assistant', text: string) => ({ kind: 'conversation', id: 'row-' + seq, role, text,
    initiator: 'user', threadId, turnId, createdAt: 1000 + seq, sourceSeqStart: seq, sourceSeqEnd: seq });
  const timeline = { maxSeq: 9, timelinePage: { olderCursor: null }, rows: [row(1, 'user', 'Explain the units'),
    row(5, 'user', planText), { ...row(8, 'assistant', 'The result is 12 square metres.'), phase: 'final' }] };
  const threadArea = { events: { list: async () => [...events].reverse() } };
  const receipts = await readChatReceipts(fake(threadArea), threadId, timeline, new Map());
  const projected = await projectChatRows(timeline.rows, { threadId, engine: 'codex', model: 'synthetic', live: false,
    turnOutcomes: receipts.outcomes, inputBoundaries: receipts.boundaries, resolveSources: async () => [] });
  const binding = { chat_id: 'chat', thread_id: threadId, project_id: 'project', host_id: 'host', library_id: 'lib',
    provider_id: 'codex' as const, scope: { kind: 'all' as const }, model: null, scope_revision: '1', archived_at_ms: null, title: 'Units' };
  // /compose(plan_change=true) intentionally creates no Python user input row.
  const inputs = vi.fn(async () => ({ inputs: { [original]: { text: 'Explain the units', mentions: [], quotes: [], attachments: [] } } }));
  await applyChatReceipts(receipts, projected, binding, fake({ inputs }), () => undefined, false);
  const final = projected.filter(message => message.role === 'assistant').at(-1);
  expect(final?.parts).toContainEqual({ type: 'text', text: 'The result is 12 square metres.' });
  expect(final?.state).toBe('done');
});

it('reports an unreadable receipt lookup as a retryable read error instead of asserting the sources changed', async () => {
  const { applyChatReceipts } = await import('../chatReceipts');
  const requestId = '69d20d09-6ef8-4066-ac73-7a10941799c5';
  const question = { receipt: requestId, compaction: false, seq: 1 };
  const turn = { id: 'turn', question, terminal: 'done' as const };
  Object.assign(question, { turn });
  const page = { questions: new Map([[1, question]]), accepted: new Map(), turns: new Map([['turn', turn]]),
    outcomes: new Map(), boundaries: new Map() };
  const reply: BbChatMessage = { id: 'answer', seq: 2, role: 'assistant', state: 'done', created_at: '2026-12-27T15:00:00Z',
    engine: 'codex', model: null, parts: [{ type: 'text', text: 'A plain confirmed answer' }], input: null, saved_page_id: null, failure: null,
    bbAssistant: { turnId: 'turn', requestId, fragments: [] } };
  const binding = { chat_id: 'chat', thread_id: 'thread', project_id: 'project', host_id: 'host', library_id: 'lib',
    provider_id: 'codex' as const, scope: { kind: 'all' as const }, model: null, scope_revision: '1', archived_at_ms: null, title: 'Chat' };
  const inputs = vi.fn().mockRejectedValueOnce(new Error('Python HTTP 503')).mockResolvedValue({ inputs: {
    [requestId]: { text: 'Simple question', attachments: [], mentions: [], quotes: [] },
  } });
  const finished = await applyChatReceipts(page, [reply], binding, fake({ inputs }), () => undefined, false)
    .then(() => true, () => false);
  expect(finished && reply.bbAssistant?.withheldReason === 'sources').toBe(false);
});

it('reopens a 320-turn conversation across bounded SDK pages without gaps or duplicated answers', async () => {
  const { mergeBbChatMessages } = await import('../../../frontend/src/kb/api/bbChatClient');
  const threadId = 'thread';
  const size = 320;
  const turns = Array.from({ length: size }, (_, index) => {
    const seq = index * 10 + 1;
    const turnId = 'turn-' + index;
    const common = { threadId, turnId, createdAt: 1000 + seq };
    const at = (offset: number) => ({ sourceSeqStart: seq + offset, sourceSeqEnd: seq + offset });
    const question = { ...common, ...at(0), id: 'question-' + index, kind: 'conversation', role: 'user', initiator: 'user',
      text: index % 2 ? 'Вопрос ' + index : 'Question ' + index };
    const work = Array.from({ length: 5 }, (_, step) => ({ ...common, ...at(step + 1), id: `${turnId}-step-${step}`,
      kind: 'work', workKind: 'tool', toolName: 'skaz_get_fragment', status: 'completed' }));
    const answer = { ...common, ...at(6), id: 'answer-' + index, kind: 'conversation', role: 'assistant', text: 'Answer / Ответ ' + index };
    return { ...common, ...at(0), id: turnId, kind: 'turn', status: 'completed', children: [question, ...work, answer] };
  });
  const timeline = vi.fn(async ({ beforeAnchorSeq, segmentLimit }: { beforeAnchorSeq?: number; segmentLimit: number }) => {
    const eligible = turns.filter(turn => turn.sourceSeqStart < (beforeAnchorSeq ?? Infinity));
    const rows = eligible.slice(-segmentLimit);
    const older = rows[0];
    return { rows, maxSeq: 3201, timelinePage: { olderCursor: eligible.length > rows.length && older ?
      { anchorSeq: older.sourceSeqStart, anchorId: older.id } : null } };
  });
  let merged: Array<BbChatMessage> = [];
  let cursor: { anchorSeq: number; anchorId: string } | undefined;
  for (let pageNo = 0; pageNo < 8; pageNo++) {
    const page = await readBbChatPage({ timeline }, threadId, cursor);
    const part = await projectChatRows(page.rows, { threadId, engine: 'codex', model: 'synthetic', live: false,
      resolveSources: async () => [] });
    merged = mergeBbChatMessages(part, merged);
    cursor = page.timelinePage.olderCursor ?? undefined;
    if (!cursor) { break; }
  }
  const answers = merged.filter(row => row.role === 'assistant');
  const tools = answers.flatMap(row => row.parts.filter(part => part.type === 'tool'));
  expect(cursor).toBeUndefined();
  expect(merged.filter(row => row.role === 'user')).toHaveLength(size);
  expect(answers).toHaveLength(size);
  expect(tools).toHaveLength(1600);
  expect(merged[0]?.parts).toContainEqual({ type: 'text', text: 'Question 0' });
  expect(answers.at(-1)?.parts).toContainEqual({ type: 'text', text: 'Answer / Ответ 319' });
});
