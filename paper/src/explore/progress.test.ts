import { expect, it } from 'vitest';
import type { KbFunnelRun, KbRunCounters } from '../types';
import { brief, progress, searchWords } from './progress';

const counters: KbRunCounters = { checked: 0, after_rules: 0, decided: 0, on_topic: 0, novelty_checked: 0, new: 0, covered: 0 };
type Run = Parameters<typeof progress>[0];
const run = (stage: KbFunnelRun['stage'], changes: Partial<Run> = {}): Run => ({ state: 'running', stage, plan: [], counters, ...changes });
const states = (value: Run) => progress(value).map(step => step.state);

it('folds the stages of the service into four steps in order', () => {
  expect(states(run('plan'))).toEqual(['now', 'next', 'next', 'next']);
  expect(states(run('collect'))).toEqual(states(run('rules')));
  expect(states(run('decision'))).toEqual(['done', 'done', 'now', 'next']);
  expect(states(run('novelty'))).toEqual(['done', 'done', 'done', 'now']);
  expect(states(run('ready', { state: 'done' }))).toEqual(['done', 'done', 'done', 'done']);
});

it('leaves the step a search stopped at open', () => {
  expect(states(run('decision', { state: 'paused' }))).toEqual(['done', 'done', 'now', 'next']);
  expect(states(run('collect', { state: 'error' }))).toEqual(['done', 'now', 'next', 'next']);
});

it('counts a search that has compared its papers as ended', () => {
  expect(states(run('novelty', { state: 'paused', stop_reason: 'budget' }))).toEqual(['done', 'done', 'done', 'done']);
});

it('shows only figures the service reported', () => {
  expect(progress(run('decision')).map(step => step.note)).toEqual([undefined, undefined, undefined, undefined]);
  const busy = run('decision', { counters: { ...counters, checked: 120, after_rules: 40, decided: 12 },
    plan: [{ area_id: null, label: 'Search', terms: ['blue light', 'melatonin'] }] });
  expect(progress(busy).map(step => step.note)).toEqual([undefined, '120 found', '12 of 40', undefined]);
  expect(searchWords(busy)).toEqual(['blue light', 'melatonin']);
  expect(brief(busy)).toBe('12 of 40');
  expect(brief(run('plan'))).toBeUndefined();
});
