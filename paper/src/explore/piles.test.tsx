import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import type { KbExploreCall, KbFinding, KbTopic, KbTopicPage, KbTopicSorting, KbWatchReport } from '../types';
import { callCards } from './Calls';
import type { Decide } from './decide';
import { DossierPane } from './DossierPane';
import { Report } from './Report';
import { SortPane } from './SortPane';
import { nextCheck, WatchChip } from './Watch';

const api = vi.hoisted(() => ({ go: vi.fn(), get: vi.fn(), send: vi.fn(() => Promise.resolve({})), invalidate: vi.fn(), report: vi.fn(), toast: vi.fn(),
  data: new Map<string, unknown>(), reload: vi.fn() }));
vi.mock('../core', () => ({ ...api, Icon: () => null, Popover: ({ children, label }: { children: React.ReactNode; label: string }) => <div role="dialog" aria-label={label}>{children}</div>,
  useData: (key: string | null) => ({ data: key ? api.data.get(key) : undefined, error: null, reload: api.reload }) }));
vi.mock('../shared/AnimalLoader', () => ({ AnimalLoader: () => null }));
vi.mock('../shared/face/Face', () => ({ Face: () => null }));
vi.mock('../chats/canvas', () => ({ ReadyCanvas: ({ block }: { block: { title?: string | null } }) => <div data-testid="canvas">{block.title}</div> }));

const topic: KbTopic = { id: 'topic', title: 'Blue light', past_titles: [], ask: 'Blue light', face: { shape: 'round', color: 'ink', eyes: 'tall' }, pinned: false, archived: false, chat_id: 'chat',
  state: 'idle', counts: { searches: 1, found: 9, papers: 3, new: 3, seen: 0, added: 0, dismissed: 0 }, watch: { every: 'week', next_at: '2030-01-07T08:00:00Z', asleep: false },
  created_at: '', active_at: '', asked_at: null };
const paper = (n: number, changes: Partial<KbFinding> = {}): KbFinding => ({
  id: 'f' + n, run_id: 'run', origin: { kind: 'search', note: 'why ' + n }, relevance: null, task_id: null, area_id: null, channel: 'search', label: 'new', area_path: [],
  reason: 'reason', wiki_refs: [], theses: [], cites_materials: [], shared_source_count: 0, repeat_hint: null, read_mark: null, material_id: null, text_available: 'unchecked',
  created_at: '', state: 'new', new_line: 'line ' + n,
  work: { id: 'w' + n, provider: 'openalex', provider_id: '', doi: null, arxiv_id: null, title: 'Paper ' + n, authors: ['A. One'],
    publication: { year: 2024, date: null, precision: 'year', origin: 'openalex', evidence_url: null }, venue: null, publication_type: null, abstract: null,
    topic_ids: [], referenced_ids: [], cited_by_count: 0, locations: [], access: { paid: false, alternatives_checked: false, free_alternative_ids: [], suggestion_shown_at: null, recommendation: null, publisher_url: null } },
  ...changes,
});
const call: KbExploreCall = { id: 'call', chat_id: 'chat', kind: 'watch', state: 'done', topic_id: 'topic', topic_title: 'Blue light', can_undo: true, created_at: '2026-12-25T08:00:00Z', every: 'week' };
const decide: Decide = { busy: new Set(), add: vi.fn(), skip: vi.fn(), restore: vi.fn() };
const allow = vi.fn(() => Promise.resolve(true));
const open = vi.fn();
const close = vi.fn();
beforeEach(() => { vi.clearAllMocks(); api.data.clear(); });

const sorting = (advised: boolean): KbTopicSorting => ({ total: 3, items: [
  { paper: paper(1), advice: advised ? 'keep' : null, why: advised ? 'It measures sleep.' : '' },
  { paper: paper(2), advice: advised ? 'remove' : null, why: advised ? 'It is about screens only.' : '' },
  { paper: paper(3), advice: null, why: '' }] });
const row = (n: number) => within(screen.getByRole('group', { name: 'What to do with «Paper ' + n + '»' }));

it('sorts by the advice of the specialist unless the user decides otherwise', async () => {
  api.data.set('explore:sorting:topic', sorting(false));
  const view = render(<SortPane topicId="topic" chatId="chat" allow={allow} open={open} close={close}/>);
  expect(screen.getByRole('status').textContent).toContain('The specialist is looking through them');
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Nothing is marked' }).disabled).toBe(true);
  fireEvent.click(row(1).getByText('Later'));
  fireEvent.click(row(1).getByText('Remove'));

  api.data.set('explore:advice:topic', sorting(true));
  view.rerender(<SortPane topicId="topic" chatId="chat" allow={allow} open={open} close={close}/>);
  expect(screen.getByText('It measures sleep.')).toBeTruthy();
  // The user's own mark stays, the untouched papers follow the advice.
  expect(row(1).getByText('Remove').getAttribute('aria-pressed')).toBe('true');
  expect(row(2).getByText('Remove').getAttribute('aria-pressed')).toBe('true');
  expect(row(3).getByText('Later').getAttribute('aria-pressed')).toBe('true');
  fireEvent.click(row(3).getByText('Keep'));

  // Reading one of them and coming back loses nothing.
  view.unmount();
  render(<SortPane topicId="topic" chatId="chat" allow={allow} open={open} close={close}/>);
  fireEvent.click(screen.getByRole('button', { name: 'Keep 1, remove 2' }));
  await waitFor(() => expect(close).toHaveBeenCalled());
  expect(allow).toHaveBeenCalledWith('Add 1 paper to Materials');
  expect(api.send).toHaveBeenCalledWith('POST', '/kb/explore/topics/topic/sort', { chat_id: 'chat', keep: ['w3'],
    remove: [{ work_id: 'w1', reason: '' }, { work_id: 'w2', reason: 'It is about screens only.' }] });
});

it('lets the user sort alone when the specialist does not answer', () => {
  api.data.set('explore:sorting:topic', { ...sorting(false), total: 60 });
  api.data.set('explore:advice:topic', { ...sorting(false), silent: true });
  render(<SortPane topicId="topic" chatId="chat" allow={allow} open={open} close={close}/>);
  expect(screen.getByText('60 papers wait for you')).toBeTruthy();
  expect(screen.getByText(/Here are 3 of them/)).toBeTruthy();
  expect(screen.getByText(/did not answer, so nothing is marked/)).toBeTruthy();
});

/** What the step says in the conversation. */
const sorted = (state: KbExploreCall['state'], kept: number, failed: number) => {
  const [card] = callCards([{ ...call, kind: 'sort', state, sorted: { to_keep: 3, kept, failed, removed: 2 } }], [topic], allow);
  expect(card?.inside).toBe(false);
  const { container, unmount } = render(<>{card?.node}</>);
  const text = container.textContent;
  unmount();
  return text;
};

it('says what sorting did and what still waits', () => {
  expect(sorted('running', 1, 0)).toBe('Adding papers to Materials: 1 of 3…');
  expect(sorted('done', 3, 0)).toBe('Sorted: 3 to Materials, 2 removed from the topic. The dossier keeps a trace.Undo');
  expect(sorted('done', 2, 1)).toContain('1 could not be added and still waits');
});

it('shows the settings of watching under the last step only', async () => {
  const cards = callCards([{ ...call, id: 'old' }, call], [topic], allow);
  render(<>{cards.map(card => <div key={card.key} data-testid={card.key}>{card.node}</div>)}</>);
  expect(within(screen.getByTestId('old')).queryByText('Weekly')).toBeNull();
  fireEvent.click(within(screen.getByTestId('call')).getByText('Daily'));
  expect(api.send).toHaveBeenCalledWith('PUT', '/kb/explore/topics/topic', { watch: 'day' });
  await waitFor(() => expect(screen.getByText<HTMLButtonElement>('Daily').disabled).toBe(false));
});

it('tells how a topic is watched, and wakes one that fell asleep', async () => {
  const { rerender } = render(<WatchChip topic={topic} allow={allow}/>);
  fireEvent.click(screen.getByText('Weekly'));
  fireEvent.click(screen.getByText('Stop watching'));
  await waitFor(() => expect(api.send).toHaveBeenCalledWith('PUT', '/kb/explore/topics/topic', { watch: 'off' }));
  rerender(<WatchChip topic={{ ...topic, watch: { every: 'day', next_at: null, asleep: true } }} allow={allow}/>);
  fireEvent.click(screen.getByText('Not watching'));
  fireEvent.click(screen.getByText('Watch again'));
  await waitFor(() => expect(screen.getByText<HTMLButtonElement>('Watch again').disabled).toBe(false));
  expect(api.send).toHaveBeenLastCalledWith('PUT', '/kb/explore/topics/topic', { watch: 'day' });
});

it('names the next check by its day', () => {
  const now = new Date(2026, 11, 25, 12);
  expect(nextCheck(new Date(2026, 11, 25, 8).toISOString(), now)).toBe('soon');
  expect(nextCheck(new Date(2026, 11, 25, 18).toISOString(), now)).toBe('today');
  expect(nextCheck(new Date(2026, 11, 26, 8).toISOString(), now)).toBe('tomorrow');
  expect(nextCheck(new Date(2026, 11, 28, 8).toISOString(), now)).toBe('Monday');
});

it('brings one report about all watched topics', () => {
  const report: KbWatchReport = { id: 'r', created_at: '', quiet: [{ topic_id: 'q', title: 'Quiet one' }], asleep: [{ topic_id: 'topic', title: 'Blue light' }],
    topics: [{ topic_id: 'topic', title: 'Blue light', papers: [paper(1), paper(2, { same_as: 'w1' }), paper(3, { state: 'dismissed' })] }] };
  render(<Report report={report} topics={[{ ...topic, watch: { every: 'week', next_at: null, asleep: true } }]} decide={decide} allow={allow}/>);
  expect(screen.getByText('New papers in 1 watched topic')).toBeTruthy();
  expect(screen.getByText('Nothing new in «Quiet one».')).toBeTruthy();
  expect(screen.getAllByText('Add')).toHaveLength(2); // the paper and the one folded under it
  expect(screen.queryByText('Paper 3')).toBeNull();
  fireEvent.click(screen.getByText('Paper 1'));
  expect(api.go).toHaveBeenCalledWith('explore', { t: 'topic' });
  expect(screen.getByText('Watch «Blue light» again')).toBeTruthy();
});

it('keeps drawings and traces of removed papers in the dossier', async () => {
  const page: KbTopicPage = { topic, searches: [], chat_ids: [], aside: [
    { work_id: 'gone', title: 'Old lamps', author: 'B. Two', year: 2019, url: 'https://arxiv.org/abs/1901.00001', gist: 'Lamps are warm.', reason: 'It repeats Paper 1.', at: '' },
    { work_id: 'click', title: 'Night work', author: null, year: null, url: null, gist: '', reason: '', at: '' }],
  notes: [{ id: 'n', kind: 'saved', text: 'How light works', papers: [], author: 'user', replaces: null, created_at: '', canvas: { kind: 'canvas', title: 'Drawing', components: [] } }] };
  render(<DossierPane page={page} papers={[]} open={open} close={close}/>);
  expect(screen.getByText('How light works').closest('figure')?.textContent).toContain('Drawing');
  expect(screen.queryByRole('region', { name: 'Saved' })).toBeNull();
  expect(screen.getByText('Why: It repeats Paper 1.')).toBeTruthy();
  expect(screen.getByText('arXiv 1901.00001')).toBeTruthy();
  expect(screen.getByText('You set it aside.')).toBeTruthy();
  fireEvent.click(screen.getAllByText('Bring back')[0]!);
  await waitFor(() => expect(api.send).toHaveBeenCalledWith('POST', '/kb/explore/topics/topic/aside/return', { work_id: 'gone' }));
});
