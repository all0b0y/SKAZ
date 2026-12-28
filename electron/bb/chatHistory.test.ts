// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { BbChatMessage, BbChatRequest } from '../../frontend/src/api/bbChat';
import { createBbChatHistory } from './chatHistory';

const ids = { project_id: 'project', host_id: 'host', provider_id: 'codex' };
const nothing = () => undefined;
const session = { libraryId: 'lib', projectId: 'project', hostId: 'host' };

function answer(requestId: string, text: string, more: Partial<BbChatMessage> = {}): BbChatMessage {
  return { id: 'answer-' + requestId, seq: 2, role: 'assistant', state: 'done', created_at: '2026-12-10T11:00:00Z',
    engine: 'codex', model: null, parts: [{ type: 'text', text }], input: null, saved_page_id: null, failure: null,
    bbAssistant: { turnId: 'turn-' + requestId, requestId, fragments: [] }, ...more };
}

function asked(id: string, text: string, more: Partial<BbChatMessage> = {}): BbChatMessage {
  return { ...answer(id, text, more), id, role: 'user', bbAssistant: undefined, created_at: '2026-12-12T09:00:00Z' };
}

interface Saved { chat_id: string; partial: boolean; whole: boolean; answers: Array<{ request_id: string; text: string }> }

function setup(open: Array<{ chat_id: string; request_ids: Array<string>; whole?: boolean }>, pages: (request: BbChatRequest) => object) {
  let current: typeof session | undefined = session;
  let changed: () => void = nothing;
  const saved: Array<Saved> = [];
  const request = vi.fn().mockImplementation(async (method: string, path: string, body: Saved) => {
    if (method === 'GET' && path.endsWith('/history')) { return { chats: open.flatMap(chat => saved.some(row => row.chat_id === chat.chat_id && !row.partial) ? [] : [{ whole: false, ...chat }]) }; }
    if (method === 'GET') { const chat_id = path.split('/').at(-1); return { chat_id, thread_id: 'thread-' + chat_id, library_id: 'lib', ...ids }; }
    saved.push(body);
    return undefined;
  });
  const read = vi.fn().mockImplementation(async (item: BbChatRequest) => pages(item));
  const history = createBbChatHistory({ backend: { request }, read, delayMs: 100, gapMs: 10,
    bootstrap: { getSession: () => current, onSessionChanged(callback) { changed = callback; return () => undefined; } } });
  return { history, read, request, saved, session(next: typeof session | undefined) { current = next; changed(); } };
}
const page = (id: string, messages: Array<BbChatMessage>, older: unknown = null) =>
  ({ kind: 'snapshot', source: 'bb', archived: false, chat: { id, messages }, older });

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

it('fills answers that ended out of sight, with every page of a long chat', async () => {
  const cursor = { anchorSeq: 5, anchorId: 'row' };
  const work = setup([{ chat_id: 'one', request_ids: ['R-1', 'R-2', 'R-3'] }], request =>
    'before' in request && request.before ? page('one', [answer('r-1', 'First')])
      : page('one', [answer('r-2', 'Second'), answer('r-3', 'Half of', { state: 'streaming' }), answer('other', 'Known')], cursor));
  await vi.advanceTimersByTimeAsync(300);
  expect(work.read).toHaveBeenCalledTimes(2);
  expect(work.saved).toEqual([{ chat_id: 'one', thread_id: 'thread-one', ...ids, whole: false, partial: false,
    answers: expect.arrayContaining([{ request_id: 'R-1', text: 'First' }, { request_id: 'R-2', text: 'Second' }]) }]);
  expect(work.saved[0]?.answers).toHaveLength(2);
  work.history.wake();
  await vi.advanceTimersByTimeAsync(300);
  expect(work.read).toHaveBeenCalledTimes(2);
  await work.history.stop();
});

it('stops at the question that has no answer yet instead of reading the whole chat', async () => {
  const cursor = { anchorSeq: 5, anchorId: 'row' };
  const work = setup([{ chat_id: 'one', request_ids: ['R-1'] }], () => page('one', [asked('q', 'Still thinking?', { bbRequestId: 'r-1' })], cursor));
  await vi.advanceTimersByTimeAsync(300);
  expect(work.read).toHaveBeenCalledOnce();
  expect(work.saved.map(row => [row.answers, row.partial])).toEqual([[[], false]]);
  await work.history.stop();
});

it('closes no question while a turn runs that may still answer it', async () => {
  const work = setup([{ chat_id: 'one', request_ids: ['r-1', 'r-2'] }], () => page('one', [
    asked('q1', 'First', { bbRequestId: 'r-1' }), answer('r-1', 'Half of', { state: 'streaming' }), asked('q2', 'And this', { bbRequestId: 'r-2' })]));
  await vi.advanceTimersByTimeAsync(300);
  expect(work.saved.map(row => row.partial)).toEqual([true]);
  await work.history.stop();
});

it('keeps an answer about code and drops only its line with a credential', async () => {
  const work = setup([{ chat_id: 'one', request_ids: ['r-1', 'r-2'], whole: true }], () => page('one', [
    asked('item:1', 'Cookie: what is it?'), answer('', 'A small file.', { id: 'a1' }),
    answer('r-1', 'Ask for it:\npassword = input()\nThen compare.'), answer('r-2', 'Read <skaz_me_turn> aloud')]));
  await vi.advanceTimersByTimeAsync(300);
  expect(work.saved[0]?.answers).toEqual([expect.objectContaining({ question: '…', text: expect.stringContaining('A small file.') }),
    { request_id: 'r-1', text: 'Ask for it:\n…\nThen compare.' }]);
  await work.history.stop();
});

it('reads a chat that another agent continued through its latest part', async () => {
  const work = setup([{ chat_id: 'old', request_ids: ['r-1'] }], request => 'chatId' in request && request.chatId === 'old'
    ? { kind: 'redirect', chatId: 'new' }
    : page('new', [answer('r-1', 'Of the new part'), answer('r-1', 'Of the old part', { id: 'bb-history:1', bbOriginChatId: 'old' })]));
  await vi.advanceTimersByTimeAsync(300);
  expect(work.saved.map(row => [row.chat_id, row.answers])).toEqual([['old', [{ request_id: 'r-1', text: 'Of the old part' }]]]);
  await work.history.stop();
});

it('reads questions too from a chat older than the copy', async () => {
  const cursor = { anchorSeq: 5, anchorId: 'row' };
  const work = setup([{ chat_id: 'one', request_ids: ['R-9'], whole: true }], request => 'before' in request && request.before
    ? page('one', [asked('item:1', 'Why does ice float?'), answer('', 'It is lighter.', { id: 'a1' }), answer('', 'Than water.', { id: 'a2' })])
    : page('one', [asked('item:2', 'Stopped?'), asked('item:3', 'Newer', { bbRequestId: 'R-9' }), answer('r-9', 'Known')], cursor));
  await vi.advanceTimersByTimeAsync(300);
  expect(work.read).toHaveBeenCalledTimes(2);
  expect(work.saved).toEqual([{ chat_id: 'one', thread_id: 'thread-one', ...ids, whole: true, partial: false, answers: [
    { request_id: 'item-1', asked_at: '2026-12-12T09:00:00Z', question: 'Why does ice float?', text: 'It is lighter.\nThan water.' },
    { request_id: 'item-2', asked_at: '2026-12-12T09:00:00Z', question: 'Stopped?', text: '' },
    { request_id: 'R-9', text: 'Known' }] }]);
  await work.history.stop();
});

it('leaves an unreadable chat alone and goes on with the next', async () => {
  const work = setup([{ chat_id: 'broken', request_ids: ['r'] }, { chat_id: 'fine', request_ids: ['r'] }], request =>
    'chatId' in request && request.chatId === 'broken' ? { kind: 'error', code: 'BB_CHAT_MISMATCH', message: '' } : page('fine', [answer('r', 'Yes')]));
  await vi.advanceTimersByTimeAsync(300);
  work.history.wake();
  await vi.advanceTimersByTimeAsync(300);
  expect(work.saved.map(row => row.chat_id)).toEqual(['fine']);
  expect(work.read).toHaveBeenCalledTimes(2);
  // The engine connected anew: what failed may work now.
  work.session({ ...session });
  await vi.advanceTimersByTimeAsync(300);
  expect(work.read).toHaveBeenCalledTimes(3);
  await work.history.stop();
});

it('waits for the chat engine, never starts it, and stops with the library', async () => {
  const work = setup([{ chat_id: 'one', request_ids: ['r'] }, { chat_id: 'two', request_ids: ['r'] }], () => {
    work.session({ ...session, libraryId: 'next' });
    return page('one', [answer('r', 'Of the previous library')]);
  });
  work.session(undefined);
  await vi.advanceTimersByTimeAsync(300);
  expect(work.request).not.toHaveBeenCalled();
  work.session(session);
  await vi.advanceTimersByTimeAsync(150);
  expect(work.read).toHaveBeenCalledOnce();
  expect(work.saved).toEqual([]);
  await work.history.stop();
  work.history.wake();
  await vi.advanceTimersByTimeAsync(500);
  expect(work.read).toHaveBeenCalledOnce();
});
