import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import type { KbFinding, KbFunnelRun, KbSearch } from '../types';
import type { Decide } from './decide';
import { SearchCard } from './SearchCard';

const api = vi.hoisted(() => ({
  go: vi.fn(), get: vi.fn(), send: vi.fn(() => Promise.resolve({})), invalidate: vi.fn(), report: vi.fn(), toast: vi.fn(),
  run: undefined as KbFunnelRun | undefined,
}));
vi.mock('../core', () => ({ ...api, Icon: () => null, useData: (key: string | null) => ({ data: key?.startsWith('explore:run:') ? api.run : undefined, reload: vi.fn() }) }));
vi.mock('../shared/AnimalLoader', () => ({ AnimalLoader: () => <i className="animal-loader"/> }));
vi.mock('./topics', () => ({ refreshTopics: vi.fn() }));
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
const show = (changes: Partial<KbSearch>, items: Array<KbFinding> = []) =>
  render(<SearchCard search={{ ...search, ...changes }} items={items} decide={decide} allow={allow} open={open}/>);
beforeEach(() => { vi.clearAllMocks(); api.run = undefined; });

it('shows the live step and its count while the search works', () => {
  api.run = run;
  const view = show({ state: 'running' });
  expect(screen.getByText('Blue light')).toBeTruthy();
  expect(screen.getByRole('status').querySelector('[aria-current=step]')?.textContent).toBe('Checking which papers fit12 of 40');
  expect(view.container.querySelectorAll('.animal-loader')).toHaveLength(1);
  fireEvent.click(screen.getByText('Pause'));
  expect(api.send).toHaveBeenCalledWith('POST', '/kb/explore/runs/run/pause');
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

it('starts with one paper, puts three beside it and hides the rest until asked', () => {
  show({}, [1, 2, 3, 4, 5, 6].map(n => paper(n)));
  expect(screen.getByText('Start with this one').parentElement?.textContent).toContain('Paper 1');
  expect(screen.getByText('line 1')).toBeTruthy();
  expect(screen.queryByText('Paper 5')).toBeNull();
  fireEvent.click(screen.getByText('2 more from this search'));
  fireEvent.click(screen.getByText('Paper 6'));
  expect(open).toHaveBeenCalledWith('w6');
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
