// Карточки SKAZ на пути к окну: правила поиска, вики целиком, только изменившееся, номер позднего ответа.
import { expect, it, vi } from 'vitest';
import { createProductBbCapabilities } from '../productCapabilities';
import { fake } from './fakes';

vi.mock('../artifacts', () => ({ saveWorkspaceArtifact: vi.fn(), saveMcpFile: vi.fn() }));
const chatId = 'chat-cards';
const base = '/kb/internal/bb/product/' + chatId;

type Listed = { cursor?: number; partial?: boolean; requestId?: string; interactions: Array<{ id: string; webSearch?: any; wiki?: any }> };
function fixture(read: (path: string) => object, post: (path: string, body: unknown) => object = () => ({ kind: 'ok' })) {
  const thread = { id: 'thread', projectId: 'project', providerId: 'codex', archivedAt: null, visibility: 'visible', deletedAt: null };
  const session = { hostId: 'host', libraryId: 'library', projectId: 'project', client: { threads: { get: vi.fn().mockResolvedValue(thread) } } };
  const reads: Array<string> = [];
  const request = vi.fn(async (method: string, path: string, body?: unknown) => {
    if (path.endsWith('/bindings/' + chatId)) {
      return { chat_id: chatId, project_id: 'project', thread_id: 'thread', provider_id: 'codex', host_id: 'host', library_id: 'library', archived_at_ms: null };
    }
    if (method === 'POST') { return post(path, body); }
    reads.push(path);
    return read(path);
  });
  const call = createProductBbCapabilities({ bootstrap: fake({ getSession: () => session }), backend: fake({ request }) });
  return { call: fake<(input: any) => Promise<Listed>>(call), reads };
}
const search = (webSearch: any, more: any = {}) => fake<object>({ id: 'web-1', kind: 'web_search', title: 'Search the web', detail: 'entropy',
  webSearch: { query: 'entropy', engine: 'codex', searcher: null, science: false, browser: false, links: [], ...webSearch },
  auto: false, status: 'allowed', effect: 'applied', decisions: [], undoable: false, ...more });
const rules = { never: ['pinterest.com'], only: ['arxiv.org', 'nature.com'], prefer: ['who.int'], origin: 'chat', everywhere_once: false, only_empty: false };
const one = async (row: any) => (await fixture(() => ({ interactions: [row] })).call({ op: 'product.list', chatId })).interactions[0]!;

it('hands the search rules and the counts of hidden links to the window', async () => {
  const row = await one(search({ rules, hidden: [{ site: 'pinterest.com', count: 3 }, { site: 'medium.com', count: 1 }] }));
  expect(row.webSearch.rules).toEqual(rules);
  expect(row.webSearch.hidden).toEqual([{ site: 'pinterest.com', count: 3 }, { site: 'medium.com', count: 1 }]);
});

it('adds nothing when no rules were in force', async () => {
  const row = await one(search({}));
  expect(row.webSearch).not.toHaveProperty('rules');
  expect(row.webSearch).not.toHaveProperty('hidden');
});

it.each([
  ['rules', { rules: { ...rules, never: 'pinterest.com' } }], ['rules', { rules: 'none' }], ['rules', { rules: { ...rules, origin: 'agent' } }],
  ['hidden', { hidden: [{ site: 5, count: 1 }] }], ['hidden', { hidden: [{ site: 'a.org', count: -2 }] }], ['hidden', { hidden: { site: 'a.org' } }],
])('drops unreadable %s and keeps the card', async (key, broken) => {
  const row = await one(search(broken));
  expect(row).toMatchObject({ id: 'web-1', status: 'allowed', webSearch: { query: 'entropy' } });
  expect(row.webSearch[key] ?? []).toEqual([]);
});

it('shows every wiki change whole, with the sources before and after', async () => {
  const long = 'Абзац о термодинамике. '.repeat(170).slice(0, 4000);
  const changes = Array.from({ length: 50 }, (_, i) => ({ op: 'replace', before: long, after: 'Абзац ' + i, citations_before: 2, citations_after: i % 3 }));
  const row = await one({ id: 'wiki-1', kind: 'wiki_edit', title: 'Энтропия', detail: null, status: 'pending', effect: null, decisions: ['allow', 'deny'],
    undoable: false, wiki: { action: 'edit', newTitle: null, linkingPages: 0, more: 0, changes } });
  expect(row.wiki.changes).toHaveLength(50);
  expect(row.wiki.changes[49]).toEqual({ op: 'replace', before: long, after: 'Абзац 49', citationsBefore: 2, citationsAfter: 1 });
});

it('reads a wiki change of an older server without the counts', async () => {
  const row = await one({ id: 'wiki-1', kind: 'wiki_edit', title: 'Энтропия', detail: null, status: 'pending', effect: null, decisions: ['allow', 'deny'],
    undoable: false, wiki: { action: 'edit', newTitle: null, linkingPages: 0, more: 2, changes: [{ op: 'add', before: null, after: 'Новое' }] } });
  expect(row.wiki).toMatchObject({ more: 2, changes: [{ op: 'add', after: 'Новое' }] });
});

const rows = (from: number, count: number) => Array.from({ length: count }, (_, i) => search({ query: 'q' + (from + i) }, { id: 'row-' + (from + i) }));

it('asks the server only for what changed since the cursor it was given', async () => {
  const { call, reads } = fixture(path => path.includes('since=77') ? { cursor: 80, partial: true, interactions: rows(4, 1) }
    : path.includes('offset=100') ? { interactions: rows(100, 30) } : { cursor: 77, interactions: rows(0, 100), nextOffset: 100 });
  const first = await call({ op: 'product.list', chatId });
  expect(first).toMatchObject({ kind: 'product', cursor: 77 });
  expect(first.interactions).toHaveLength(130);
  expect(first.partial).toBeFalsy();
  expect(reads).toEqual([base, base + '?offset=100']);
  reads.length = 0;
  const next = await call({ op: 'product.list', chatId, since: 77 });
  expect(next).toMatchObject({ kind: 'product', cursor: 80, partial: true });
  expect(next.interactions.map(row => row.id)).toEqual(['row-4']);
  expect(reads).toEqual([base + '?since=77']);
});

it('returns the whole list when the server no longer knows the cursor', async () => {
  const { call, reads } = fixture(path => path.includes('offset=100') ? { interactions: rows(100, 1) }
    : { cursor: 5, interactions: rows(0, 100), nextOffset: 100 });
  const reply = await call({ op: 'product.list', chatId, since: 900 });
  expect(reply.partial).toBeFalsy();
  expect(reply.cursor).toBe(5);
  expect(reply.interactions).toHaveLength(101);
  expect(reads).toEqual([base + '?since=900', base + '?offset=100']);
});

it.each([-1, 1.5, '7', null, Number.MAX_SAFE_INTEGER + 1])('refuses the cursor %s from the window', async since => {
  const { call, reads } = fixture(() => ({ interactions: [] }));
  await expect(call({ op: 'product.list', chatId, since })).rejects.toThrow();
  expect(reads).toEqual([]);
});

it('works with a server that sends no cursor', async () => {
  const reply = await fixture(() => ({ interactions: rows(0, 2) })).call({ op: 'product.list', chatId });
  expect(reply.interactions).toHaveLength(2);
  expect(reply.cursor).toBeUndefined();
});

const question = { id: 'q-late', kind: 'question', title: 'Какую версию?', detail: null, status: 'pending', effect: null, decisions: [], undoable: false, late: true, answer: null,
  questions: [{ id: 'q-late', prompt: 'Какую версию?', options: [], multiSelect: false, allowFreeText: true, required: true }] };
it.each([
  ['keeps the send number of a late answer', '3f2b8c1e-52a4-5d0e-9a51-0c6f1f2f9f11', '3f2b8c1e-52a4-5d0e-9a51-0c6f1f2f9f11'],
  ['drops a send number that is not one', '../../send', undefined], ['works without a send number', undefined, undefined],
])('%s', async (_name, request_id, expected) => {
  const { call } = fixture(() => ({ interactions: [question] }), () => ({ kind: 'message', text: 'Мой ответ: вторую', ...(request_id && { request_id }) }));
  const reply = await call({ op: 'product.answer', chatId, interactionId: 'q-late', text: 'вторую' });
  expect(reply).toMatchObject({ kind: 'message', text: 'Мой ответ: вторую' });
  expect(reply.requestId).toBe(expected);
});
