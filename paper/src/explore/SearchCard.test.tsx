import { fireEvent, render, screen } from '@testing-library/react';
import { Fragment } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';
import type { KbFinding, KbFunnelRun, KbScienceSettings, KbSearch } from '../types';
import type { Decide } from './decide';
import { searchCards } from './SearchCard';

const api = vi.hoisted(() => ({
  go: vi.fn(), get: vi.fn(), send: vi.fn(() => Promise.resolve({})), invalidate: vi.fn(), report: vi.fn(), toast: vi.fn(),
  next: vi.fn(() => Promise.resolve()), drop: vi.fn(() => Promise.resolve()),
  run: undefined as KbFunnelRun | undefined,
  science: undefined as Partial<KbScienceSettings> | undefined,
}));
vi.mock('../core', () => ({ ...api, Icon: () => null, useData: (key: string | null) => ({ data: key?.startsWith('explore:run:') ? api.run : key === 'settings:science' ? api.science : undefined, reload: vi.fn() }) }));
vi.mock('../shared/AnimalLoader', () => ({ AnimalLoader: () => <i className="animal-loader"/> }));
vi.mock('./topics', () => ({ refreshTopics: vi.fn(), nextPapers: api.next, dropCorrection: api.drop }));
vi.mock('./ChatPapers', () => ({ CheckActions: ({ check }: { check: (choice: string) => void }) =>
  <button type="button" onClick={() => check('download_local')}>Choose</button> }));

const search: KbSearch = {
  id: 'run', name: '', owner: 'explore', origin: { kind: 'search', note: '' }, area_id: null, query: 'Blue light', state: 'done', stage: 'ready', stop_reason: null,
  checkpoint_id: null, checkpoint_revision: null, found: 120, fit: 12, new: 5, no_text: 0, unseen: 0, created_at: '', updated_at: '',
};
const run: KbFunnelRun = {
  id: 'run', owner: 'explore', state: 'running', stage: 'decision', stop_reason: null,
  budget: { unit: 'candidate', limit: 100, used: 1, remaining: 99, total_used: 1, batch: 1, free_only: false },
  counters: { checked: 120, after_rules: 40, decided: 12, on_topic: 0, novelty_checked: 0, new: 0, covered: 0 },
  checkpoint: { id: 'point', revision: 3, stage: 'decision', cursor: null, completed_ids: [], pending_ids: [], saved_at: '' },
  created_at: '', updated_at: '', decision_choices: [], decision_provider: null, retry_at: null, area_id: null,
  plan: [], task_id: null, query: 'Blue light', channels: ['search'], active_area_ids: [],
};
const paper = (n: number, changes: Partial<KbFinding> = {}): KbFinding => ({
  id: 'f' + n, run_id: 'run', origin: { kind: 'search', note: 'why ' + n }, relevance: null, task_id: null, area_id: null, channel: 'search', label: 'new', area_path: [],
  reason: 'reason', wiki_refs: [], theses: [], cites_materials: [], shared_source_count: 0, repeat_hint: null, read_mark: null, material_id: null, text_available: 'unchecked',
  created_at: '', state: 'new', new_line: 'line ' + n,
  work: { id: 'w' + n, provider: 'openalex', provider_id: '', doi: null, arxiv_id: null, title: 'Paper ' + n, authors: ['A. One'],
    publication: { year: 2024, date: null, precision: 'year', origin: 'openalex', evidence_url: null }, venue: null, publication_type: null, abstract: null,
    topic_ids: [], referenced_ids: [], cited_by_count: 0, locations: [], access: { paid: false, alternatives_checked: false, free_alternative_ids: [], suggestion_shown_at: null, recommendation: null, publisher_url: null } },
  ...changes,
});
const decide: Decide = { busy: new Set(), add: vi.fn(), skip: vi.fn(), restore: vi.fn() };
const open = vi.fn();
const allow = vi.fn(() => Promise.resolve(true));
const page = (searches: Array<KbSearch>, items: Array<KbFinding> = []) => render(<>{searchCards({ topicId: 'topic', searches, items, decide, allow, open })
  .map(card => <Fragment key={card.key}>{card.node}</Fragment>)}</>);
const show = (changes: Partial<KbSearch>, items: Array<KbFinding> = []) => page([{ ...search, ...changes }], items);
beforeEach(() => { vi.clearAllMocks(); api.run = undefined; api.science = undefined; });

it('tells the step in one line and opens all of them with the words that left', () => {
  api.run = { ...run, rounds: [
    { kind: 'words', terms: ['blue light', 'melatonin'], found: 90, done: true, silent: ['arxiv'] },
    { kind: 'words', terms: ['evening lamps'], found: 20, done: true }, { kind: 'citations', terms: [], found: 10, done: true }] };
  const view = show({ state: 'running' });
  expect(screen.getByText('Blue light')).toBeTruthy();
  expect(screen.getByRole('status').textContent).toBe('Keeping what is on topic · 12 of 40');
  expect(view.container.querySelectorAll('.x-runc__p i')).toHaveLength(4);
  fireEvent.click(screen.getByLabelText('Steps of the search'));
  expect(view.container.querySelector('[aria-current=step]')?.textContent).toBe('Keeping what is on topic12 of 40');
  expect([...view.container.querySelectorAll('.x-words span')].map(word => word.textContent)).toEqual(['blue light', 'melatonin', 'evening lamps']);
  expect(screen.getByText('+90').parentElement?.textContent).toBe('First words +90 · arXiv did not answer');
  // The open list says where the search is, so the line above it is gone.
  expect(screen.queryByRole('status')).toBeNull();
  expect(screen.getByText('+10').parentElement?.textContent).toContain('Citations of the closest papers');
  expect(view.container.querySelectorAll('.animal-loader')).toHaveLength(1);
  fireEvent.click(screen.getByText('Pause'));
  expect(api.send).toHaveBeenCalledWith('POST', '/kb/explore/runs/run/pause');
});

it('says that the papers are from arXiv alone and leads to the key', () => {
  const silent: KbSearch['rounds'] = [{ kind: 'words', terms: ['blue light'], found: 9, done: true, silent: ['openalex'] }, { kind: 'citations', terms: [], found: 0, done: true }];
  api.science = { openalex_key_configured: false };
  const view = show({ rounds: silent });
  expect(view.container.querySelector('[data-note=arxiv]')?.textContent).toContain('this is from arXiv only');
  fireEvent.click(screen.getByText('Add a free key'));
  expect(api.go).toHaveBeenCalledWith('settings', { tab: 'search', row: 'openalex-key' });
  view.unmount();
  // The key is there and works: OpenAlex was just busy.
  api.science = { openalex_key_configured: true, openalex_key_works: true };
  const keyed = show({ rounds: silent });
  expect(keyed.container.querySelector('[data-note=arxiv] button')).toBeNull();
  keyed.unmount();
  // OpenAlex answered one round, so the papers are not from arXiv alone.
  const mixed = show({ rounds: [...silent, { kind: 'words', terms: ['evening lamps'], found: 4, done: true }] });
  expect(mixed.container.querySelector('[data-note=arxiv]')).toBeNull();
});

it('keeps a correction in the card, with Undo only while it can still change the search', () => {
  const notes = [{ id: 'note', text: 'skip surveys' }];
  api.run = { ...run, notes };
  const view = show({ state: 'running' });
  expect(screen.getByText('Your note: skip surveys')).toBeTruthy();
  fireEvent.click(screen.getByText('Undo'));
  expect(api.drop).toHaveBeenCalledWith('run', 'note');
  view.unmount();
  api.run = undefined;
  show({ notes });
  expect(screen.getByText('Your note: skip surveys')).toBeTruthy();
  expect(screen.queryByText('Undo')).toBeNull();
});

it('continues a paused search, and asks for a model only when the service needs one', async () => {
  api.run = { ...run, state: 'paused', stop_reason: 'needs_check' };
  const view = show({ state: 'paused' });
  expect(screen.getByText(/Papers are ready to check/)).toBeTruthy();
  fireEvent.click(screen.getByText('Continue'));
  await vi.waitFor(() => expect(api.send).toHaveBeenCalledWith('POST', '/kb/explore/runs/run/continue', { checkpoint_id: 'point', revision: 3 }));
  view.unmount();
  api.run = { ...run, state: 'paused', stop_reason: 'decision_model_required', decision_choices: ['download_local'] };
  show({ state: 'paused' });
  expect(screen.queryByText('Continue')).toBeNull();
  fireEvent.click(screen.getByText('Choose'));
  await vi.waitFor(() => expect(api.send).toHaveBeenLastCalledWith('POST', '/kb/explore/runs/run/continue', { checkpoint_id: 'point', revision: 3, decision_choice: 'download_local' }));
});

it.each([['agent_limit', /usage limit of your model is reached/], ['agent_failed', /model did not answer/]] as const)('names the model, not the catalogues, when it stopped the search: %s', (reason, words) => {
  api.science = { openalex_key_configured: false };
  api.run = { ...run, state: 'paused', stop_reason: reason };
  show({ state: 'paused' });
  expect(screen.getByText(words).textContent).toContain('message field');
  expect(screen.getByText('Continue')).toBeTruthy();
  expect(screen.queryByText('Add a free key')).toBeNull();
});

it('says why a search brought nothing', () => {
  const none = show({ fit: 0, new: 0 });
  expect(none.container.textContent).toContain('Looked through 120 papers, 0 on topic.');
  expect(screen.getByText('None of them answers the question. Other words may find more.')).toBeTruthy();
  expect(none.container.textContent).not.toContain('your library');
  none.unmount();
  const unsure = show({ fit: 0, new: 0, undecided: 51 });
  expect(unsure.container.textContent).toContain('0 on topic, 51 not judged.');
  expect(screen.getByText('The model could not say about 51 papers whether they answer the question.')).toBeTruthy();
  unsure.unmount();
  show({ fit: 12, new: 0 });
  expect(screen.getByText('Nothing here that your library doesn’t have yet.')).toBeTruthy();
});

it('starts with one paper, puts three beside it and hides the rest until asked', () => {
  show({}, [1, 2, 3, 4, 5, 6].map(n => paper(n)));
  expect(screen.getByText('Start with this one').parentElement?.textContent).toContain('Paper 1');
  expect(screen.getByText('line 1')).toBeTruthy();
  expect(screen.queryByText('Paper 5')).toBeNull();
  fireEvent.click(screen.getByText('2 more from this search'));
  fireEvent.click(screen.getByText('Paper 6'));
  expect(open).toHaveBeenCalledWith('w6');
});

it('shows a later portion where it was asked for, with one way to more papers under the last', async () => {
  const view = show({ waiting: 1, created_at: '2026-12-24T10:00:00Z' }, [paper(1, { portion: 1 }), paper(2, { portion: 1 }),
    paper(3, { portion: 2, brought_at: '2026-12-24T11:00:00Z' })]);
  const cards = [...view.container.querySelectorAll('.x-find')];
  expect(cards.map(card => card.querySelector('.x-main__t')?.textContent)).toEqual(['Paper 1', 'Paper 3']);
  expect(cards.map(card => card.querySelectorAll('[data-act=x-next]').length)).toEqual([0, 1]);
  expect(screen.getByText('1 more waits')).toBeTruthy();
  fireEvent.click(screen.getByText('Next papers'));
  await vi.waitFor(() => expect(api.next).toHaveBeenCalledWith('topic'));
  expect(allow).not.toHaveBeenCalled();
});

it('goes wider after the fifteen compared papers and does not call that search paused', async () => {
  api.run = { ...run, state: 'paused', stop_reason: 'budget' };
  show({ state: 'paused', stop_reason: 'budget' }, [paper(1, { portion: 1 })]);
  expect(screen.queryByText(/Search paused/)).toBeNull();
  expect(screen.getByText('Looked through 120 papers, 12 on topic. Of the closest, 5 were new to you.')).toBeTruthy();
  fireEvent.click(screen.getByText('Search wider'));
  await vi.waitFor(() => expect(api.next).toHaveBeenCalledWith('topic'));
  expect(allow).toHaveBeenCalled();
});

it('offers nothing more while a search works or waits for the user', () => {
  api.run = run;
  const view = show({ state: 'running', waiting: 3 }, [paper(1)]);
  expect(screen.queryByText('Next papers')).toBeNull();
  view.unmount();
  api.run = { ...run, state: 'paused', stop_reason: 'user_pause' };
  show({ state: 'paused', stop_reason: 'user_pause' });
  expect(screen.queryByText('Search wider')).toBeNull();
});

it('folds papers with the same idea under the first one', () => {
  const view = show({}, [paper(1, { portion: 1 }), paper(2, { same_as: 'w1' }), paper(3, { same_as: 'w1' }), paper(4, { same_as: 'gone', portion: 1 }), paper(5, { same_as: 'w4' })]);
  expect(view.container.querySelectorAll('.x-px > .x-near > li')).toHaveLength(1);
  expect(screen.getByText('2 more about the same').closest('details')?.textContent).toContain('Paper 3');
  expect(screen.getByText(/One more about the same/).textContent).toContain('Paper 5');
});

it('leads to a paper that another topic shows', () => {
  show({ elsewhere: [{ work_id: 'w9', title: 'Paper 9', topic_id: 'sleep', topic_title: 'Sleep' }] });
  expect(screen.getByText(/Also on this question, in «Sleep»/)).toBeTruthy();
  fireEvent.click(screen.getByText('Paper 9'));
  expect(api.go).toHaveBeenCalledWith('explore', { t: 'sleep' });
});

it('leaves out papers of other searches and those set aside, and says when nothing is left', () => {
  const view = show({}, [paper(1, { state: 'dismissed' }), paper(2, { run_id: 'other' })]);
  expect(screen.queryByText('Paper 1')).toBeNull();
  expect(screen.queryByText('Paper 2')).toBeNull();
  expect(screen.getByText('You decided about every paper of this search.')).toBeTruthy();
  view.unmount();
  show({ found: 0, fit: 0, new: 0 });
  expect(screen.getByText('Nothing was found for these words.')).toBeTruthy();
});
