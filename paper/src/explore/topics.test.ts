import { expect, it, vi } from 'vitest';
import type { KbTopic } from '../types';
import { deleteTopic, splitTopics } from './topics';

const api = vi.hoisted(() => ({ get: vi.fn(), send: vi.fn(() => Promise.resolve({})), invalidate: vi.fn(), report: vi.fn(), toast: vi.fn(), useData: vi.fn() }));
const chats = vi.hoisted(() => ({ order: [] as Array<string>, readConversation: vi.fn(), archiveConversation: vi.fn(), deleteArchivedConversation: vi.fn() }));
vi.mock('../core', () => api);
vi.mock('../chats/model', () => chats);

const old = new Date(Date.now() - 40 * 86_400_000).toISOString();
const recent = new Date().toISOString();
const topic = (id: string, changes: Partial<KbTopic> = {}): KbTopic => ({
  id, title: id, past_titles: [], ask: id, face: { shape: 'round', color: 'ink', eyes: 'tall' }, pinned: false, archived: false, chat_id: null, state: 'idle',
  counts: { searches: 1, found: 0, papers: 0, new: 0, seen: 0, added: 0, dismissed: 0 }, created_at: old, active_at: old, asked_at: null, ...changes });
const fresh = { searches: 1, found: 9, papers: 2, new: 2, seen: 0, added: 0, dismissed: 0 };

it('puts pinned, searching and fresh topics first', () => {
  const { open } = splitTopics([topic('plain', { active_at: recent }), topic('fresh', { counts: fresh }), topic('busy', { state: 'searching' }), topic('pinned', { pinned: true })]);
  expect(open.map(row => row.id)).toEqual(['pinned', 'busy', 'fresh', 'plain']);
});

it('keeps a topic in its place while its new papers are being read', () => {
  const rows = [topic('plain', { active_at: recent }), topic('read')];
  expect(splitTopics(rows, new Set(['read'])).open.map(row => row.id)).toEqual(['read', 'plain']);
});

it('folds away silent topics only when the list is long', () => {
  const few = [topic('a'), topic('b')];
  expect(splitTopics(few).quiet).toEqual([]);
  const many = [...few, topic('c', { counts: fresh }), topic('d', { pinned: true }), topic('e', { active_at: recent }), topic('f', { asked_at: recent }), topic('g')];
  expect(splitTopics(many).quiet.map(row => row.id)).toEqual(['a', 'b', 'g']);
});

it('deletes the conversations before their topic', async () => {
  const order: Array<string> = [];
  api.get.mockResolvedValue({ chat_ids: ['one', 'two'] });
  chats.readConversation.mockImplementation((id: string) => Promise.resolve({ kind: 'snapshot', archived: id === 'two', chat: { id } }));
  chats.archiveConversation.mockImplementation(({ id }: { id: string }) => { order.push('archive ' + id); return Promise.resolve(); });
  chats.deleteArchivedConversation.mockImplementation(({ id }: { id: string }) => { order.push('delete ' + id); return Promise.resolve([id]); });
  api.send.mockImplementation((...args: Array<unknown>) => { order.push(args.join(' ')); return Promise.resolve({}); });
  await deleteTopic('t');
  expect(order).toEqual(['archive one', 'delete one', 'delete two', 'DELETE /kb/explore/topics/t']);
});
