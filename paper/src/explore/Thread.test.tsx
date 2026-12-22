import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import type { KbFunnelRun } from '../types';
import { Thread } from './Thread';

const api = vi.hoisted(() => ({ go: vi.fn(), get: vi.fn(), useData: vi.fn(() => ({ reload: vi.fn() })) }));
vi.mock('../core', () => ({ ...api, Icon: () => null }));
vi.mock('../shared/AnimalLoader', () => ({ AnimalLoader: () => <i className="animal-loader"/> }));
vi.mock('./data', async () => ({
  running: ({ state }: { state: string }) => state === 'running' || state === 'queued',
  stopHint: (reason: string) => reason === 'needs_check' ? 'Papers are ready to check.' : '',
}));
vi.mock('./ChatPapers', () => ({ CheckActions: ({ check }: { check: (choice: string) => void }) =>
  <button type="button" onClick={() => check('download_local')}>Choose</button> }));

const run: KbFunnelRun = {
  id: 'run', owner: 'explore', state: 'running', stage: 'decision', stop_reason: null,
  budget: { unit: 'candidate', limit: 100, used: 1, remaining: 99, total_used: 1, batch: 1, free_only: false },
  counters: { checked: 120, after_rules: 40, decided: 12, on_topic: 0, novelty_checked: 0, new: 0, covered: 0 },
  checkpoint: { id: 'point', revision: 3, stage: 'decision', cursor: null, completed_ids: [], pending_ids: [], saved_at: '' },
  created_at: '', updated_at: '', decision_choices: [], decision_provider: null, retry_at: null, area_id: null,
  plan: [], task_id: null, query: 'Blue light', channels: ['search'], active_area_ids: [],
};
const resume = vi.fn();
const again = vi.fn();
const show = (changes: Partial<KbFunnelRun>, empty = true) =>
  render(<Thread query="Blue light" run={{ ...run, ...changes }} busy={false} resume={resume} again={again} empty={empty}><p>Papers</p></Thread>);
beforeEach(() => { vi.clearAllMocks(); });

it('shows the goal, the live step and its count while the agent works', () => {
  const view = show({});
  expect(screen.getByText('Blue light')).toBeTruthy();
  expect(screen.getByRole('status').querySelector('[aria-current=step]')?.textContent).toBe('Checking which papers fit12 of 40');
  expect(view.container.querySelectorAll('.animal-loader')).toHaveLength(1);
  expect(screen.queryByText('Search again')).toBeNull();
  expect(screen.queryByText(/Nothing/)).toBeNull();
});

it('continues a paused search, and asks for a model only when the service needs one', () => {
  const view = show({ state: 'paused', stop_reason: 'needs_check' });
  expect(screen.getByText(/Papers are ready to check/)).toBeTruthy();
  fireEvent.click(screen.getByText('Continue'));
  expect(resume).toHaveBeenCalledWith();
  view.unmount();
  show({ state: 'paused', stop_reason: 'decision_model_required', decision_choices: ['download_local'] });
  expect(screen.queryByText('Continue')).toBeNull();
  fireEvent.click(screen.getByText('Choose'));
  expect(resume).toHaveBeenLastCalledWith('download_local');
});

it('says what a finished search brought and offers to repeat it', () => {
  const view = show({ state: 'done', stage: 'ready' });
  expect(screen.getByText('Looked through 120 papers')).toBeTruthy();
  expect(screen.getByText('Nothing here that your library doesn’t have yet.')).toBeTruthy();
  fireEvent.click(screen.getByText('Search again'));
  expect(again).toHaveBeenCalledTimes(1);
  view.unmount();
  show({ state: 'done', stage: 'ready' }, false);
  expect(screen.queryByText(/Nothing/)).toBeNull();
});
