import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { KbMessage, KbMessagePart, KbPermissionPart, KbQuestionPart } from '../../api/kb/types.gen';
import { CallChip, ThoughtLine, callStates, formatSeconds } from './ThoughtLine';

const START = Date.parse('2026-10-28T10:00:00Z');
const tool = (name: string, label: string, meta: Partial<Extract<KbMessagePart, { type: 'tool' }>> = {}): KbMessagePart =>
  ({ type: 'tool', name, label, status: 'running', ...meta });
const text = (t: string): KbMessagePart => ({ type: 'text', text: t });
function msg(parts: Array<KbMessagePart>, state: KbMessage['state'] = 'streaming'): KbMessage {
  return {
    id: 'a1', seq: 2, role: 'assistant', created_at: new Date(START).toISOString(), engine: 'claude_code', model: 'opus',
    state, parts, failure: null, saved_page_id: null, input: null,
  };
}

function firstRow() {
  const [row] = within(screen.getByRole('list')).getAllByRole('listitem');
  if (!row) { throw new Error('Missing trace row'); }
  return row;
}

function startClock(elapsed = 0) {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
  vi.setSystemTime(START + elapsed);
}

afterEach(() => { cleanup(); vi.useRealTimers(); delete document.documentElement.dataset.motion; });

it('shows confirmed distinct totals across parallel calls and keeps them with inline BB tools', () => {
  const parts = [
    tool('skaz_search', 'Searched', { status: 'done', found_materials: 5 }),
    tool('skaz_grep', 'Searched text', { status: 'done', found_materials: 3 }),
    tool('skaz_read_material', 'Read', { status: 'done', read_materials: 2 }),
    tool('skaz_read_material', 'Failed', { status: 'error', read_materials: 10 }),
  ];
  const { rerender } = render(<ThoughtLine message={msg(parts)} head={null} />);
  fireEvent.click(screen.getByRole('button'));
  expect(screen.getByText('Materials · 5 found · 2 read')).toBeInTheDocument();
  rerender(<ThoughtLine message={msg(parts, 'done')} head={null} inlineTools cited={1} />);
  expect(screen.getByText('Materials · 5 found · 2 read · 1 cited')).toBeInTheDocument();
  rerender(<ThoughtLine message={msg([tool('skaz_search', 'Searched', { status: 'done' })], 'done')} head={null} inlineTools />);
  expect(screen.queryByText(/Materials ·/u)).toBeNull();
});

describe('callStates: only explicit persisted tool outcomes', () => {
  it('parallel calls stay running when another call or text follows, until their own result', () => {
    const parts = [tool('skaz_search', 'Searched «entropy»'), tool('skaz_read_page', 'Read page Entropy')];
    expect(callStates(parts, 'streaming').map((c) => c.state)).toEqual(['run', 'run']);
    expect(callStates([...parts, text('Entropy is…')], 'streaming').map((c) => c.state)).toEqual(['run', 'run']);
    const more = [...parts, text('Now the textbook.'), tool('skaz_read_material', 'Read Textbook'), tool('skaz_search', 'Searched «W»')];
    expect(callStates(more, 'streaming').map((c) => c.state)).toEqual(['run', 'run', 'run', 'run']);
  });

  it('a permission, question or following text never completes a call waiting on the user', () => {
    const permission: KbPermissionPart = {
      type: 'permission', id: 'perm-1', kind: 'edit', engine: 'claude_code', page_id: 'page-1',
      title: 'Entropy', status: 'pending', auto: false, reason: null,
      summary: { added: 0, changed: 1, removed: 0, user_notes_untouched: true },
      changes: [{ op: 'replace', block_id: 'b1', label: 'Changed', before: 'Definition', after: 'Updated definition', block_kind: 'explanation' }],
    };
    const question: KbQuestionPart = {
      type: 'question', id: 'q-1', engine: 'claude_code', question: 'What should I read next?',
      options: [{ label: 'The textbook', description: 'Start with chapter 2.', recommended: true }],
      allow_other: true, status: 'pending', answer: null,
    };
    expect(callStates([tool('skaz_search', 'Searched'), permission], 'streaming').map((c) => c.state)).toEqual(['run']);
    expect(callStates([tool('skaz_search', 'Searched'), question], 'streaming').map((c) => c.state)).toEqual(['run']);
    expect(callStates([tool('skaz_search', 'Searched'), permission, text('Found it.')], 'streaming').map((c) => c.state)).toEqual(['run']);
  });

  it('an answer end cannot invent success or a result; explicit final outcomes survive', () => {
    const parts = [tool('skaz_search', 'Searched', { status: 'done' }), tool('skaz_read_page', 'Read page Entropy')];
    for (const state of ['done', 'cancelled', 'interrupted'] as const) {
      expect(callStates(parts, state).map((c) => c.state)).toEqual(['done', 'unknown']);
    }
    expect(callStates([parts[0]!, text('So…'), tool('skaz_read_page', 'Read', { status: 'stopped' })], 'cancelled').map((c) => c.state))
      .toEqual(['done', 'stopped']);
  });

  it('retains old search calls which have no search record', () => {
    expect(callStates([tool('mcp__skaz__skaz_web_search', 'Used web search'), tool('skaz_search', 'Searched', { status: 'done' })], 'done')
      .map(({ label, state }) => ({ label, state })))
      .toEqual([{ label: 'Used web search', state: 'unknown' }, { label: 'Searched', state: 'done' }]);
  });
});

it('formats elapsed time as tenths of a second or minutes and seconds', () => {
  expect(formatSeconds(0)).toBe('0.0 s');
  expect(formatSeconds(4.56)).toBe('4.5 s');
  expect(formatSeconds(59.99)).toBe('59.9 s');
  expect(formatSeconds(65)).toBe('1:05');
  expect(formatSeconds(-3)).toBe('0.0 s');
});

describe('ThoughtLine while the agent works', () => {
  it('keeps the summary visible and the steps folded while the live timer advances', () => {
    startClock(2300);
    const m = msg([tool('skaz_search', 'Searched «entropy»')]);
    const { container } = render(<ThoughtLine message={m} head={null} />);
    const toggle = screen.getByRole('button');
    expect(toggle).toHaveClass('th__sum');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(toggle.querySelector('.th__label')).toHaveClass('shimmer');
    expect(toggle.querySelector('.th__mark--live i')).toBeInTheDocument();
    expect(screen.getByRole('timer')).toHaveTextContent('2.3 s');
    act(() => { vi.advanceTimersByTime(1000); });
    expect(screen.getByRole('timer')).toHaveTextContent('3.3 s');
    expect(screen.queryByRole('list')).toBeNull();
    expect(container.querySelector('.th__fold')).toHaveAttribute('inert');
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(firstRow()).toHaveTextContent('Searched «entropy»');
    expect(firstRow()).toHaveAttribute('data-state', 'run');
  });

  it('a running row uses its own start and freezes at its measured duration', () => {
    startClock(1000);
    const m0 = msg([]);
    const { rerender } = render(<ThoughtLine message={m0} head={null} />);
    const m1 = msg([tool('skaz_search', 'Searched «entropy»', { started_at: new Date(START + 1000).toISOString() })]);
    rerender(<ThoughtLine message={m1} head={null} />);
    fireEvent.click(screen.getByRole('button'));
    act(() => { vi.advanceTimersByTime(1200); });
    expect(firstRow().querySelector('.call__t')).toHaveTextContent('1.2 s');
    const m2 = msg([...m1.parts, tool('skaz_read_page', 'Read page Entropy')]);
    rerender(<ThoughtLine message={m2} head={null} />);
    act(() => { vi.advanceTimersByTime(800); });
    expect(firstRow()).toHaveAttribute('data-state', 'run');
    expect(firstRow().querySelector('.call__t')).toHaveTextContent('2.0 s');
    const m3 = msg([tool('skaz_search', 'Searched «entropy»', { status: 'done', duration_ms: 2000 }),
      tool('skaz_read_page', 'Read page Entropy', { status: 'done', duration_ms: 800 }), text('Entropy is…')]);
    rerender(<ThoughtLine message={m3} head={null} />);
    act(() => { vi.advanceTimersByTime(2000); });
    expect(firstRow()).toHaveAttribute('data-state', 'done');
    expect(firstRow().querySelector('.call__t')).toHaveTextContent('2.0 s');
    expect(firstRow().querySelector('.call__ic use')).toHaveAttribute('href', '#i-search');
  });

  it('shows the live heading and timer even on a text-only stream', () => {
    startClock(1000);
    const { rerender, container } = render(<ThoughtLine message={msg([])} head={null} />);
    const label = container.querySelector('.th__label');
    expect(label).toHaveTextContent(/\S/);
    rerender(<ThoughtLine message={msg([text('Entropy is…')])} head={null} />);
    expect(label).toHaveTextContent(/\S/);
    expect(screen.getByRole('timer')).toHaveTextContent('1.0 s');
    act(() => { vi.advanceTimersByTime(2000); });
    expect(screen.getByRole('timer')).toHaveTextContent('3.0 s');
    rerender(<ThoughtLine message={msg([text('Entropy is…')], 'done')} head={null} />);
    expect(screen.queryByRole('timer')).toBeNull();
    expect(container).toBeEmptyDOMElement();
  });
});

describe('ThoughtLine after the answer', () => {
  it('keeps the trace folded by default after a measured answer and opens on demand', async () => {
    const parts = [tool('skaz_search', 'Searched «entropy»', { status: 'done' }), tool('skaz_read_page', 'Read page Entropy', { status: 'done' })];
    const { rerender } = render(<ThoughtLine message={msg(parts)} head={null} />);
    const done = { ...msg([...parts, text('Entropy is…')], 'done'), work_duration_ms: 4600 };
    rerender(<ThoughtLine message={done} head={null} />);
    const toggle = screen.getByRole('button', { name: /Worked for 4\.6 s\s*·\s*2 steps/ });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('list')).toBeNull();
    await userEvent.setup().click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(within(screen.getByRole('list')).getAllByRole('listitem').map((row) => row.getAttribute('data-state')))
      .toEqual(['done', 'done']);
  });

  it('keeps all steps in original order and preserves the explicitly open trace when work ends', () => {
    const labels = Array.from({ length: 18 }, (_, i) => `Search ${i + 1}`);
    const parts = labels.map((label) => tool('skaz_search', label, { status: 'done' }));
    const { rerender } = render(<ThoughtLine message={msg(parts)} head={null} />);
    fireEvent.click(screen.getByRole('button'));
    const rowLabels = () => within(screen.getByRole('list')).getAllByRole('listitem')
      .map((row) => row.querySelector('.call__lb')?.textContent?.trim());
    expect(rowLabels()).toEqual(labels);
    rerender(<ThoughtLine message={{ ...msg(parts, 'done'), work_duration_ms: 3200 }} head={null} />);
    const toggle = screen.getByRole('button', { name: /18 steps/ });
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(rowLabels()).toEqual(labels);
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('list')).toBeNull();
  });

  it('distinguishes absent timing and a measured zero after reopening', () => {
    const m = msg([tool('skaz_read_page', 'Read page Entropy'), text('Entropy is…')], 'done');
    const { rerender } = render(<ThoughtLine message={m} head={null} />);
    expect(screen.getByRole('button', { name: /1 step/ }).textContent).not.toMatch(/\d s\b/);
    rerender(<ThoughtLine message={{ ...m, work_duration_ms: 0 }} head={null} />);
    expect(screen.getByRole('button', { name: /1 step/ })).toHaveTextContent('0.0 s');
  });
});

it.each(['run', 'stopped', 'done', 'error', 'unknown'] as const)('presents an accurate %s row without inventing duration', (state) => {
  render(<ol><CallChip call={{ index: 0, name: 'skaz_search', label: 'Searched «entropy»', state }} /></ol>);
  const row = firstRow();
  expect(row).toHaveAttribute('data-state', state);
  expect(row).toHaveTextContent('Searched «entropy»');
  expect(row.querySelector('.call__ic use')).toHaveAttribute('href', state === 'run' ? '#i-loader-circle' : '#i-search');
  expect(row.querySelector('.call__t')?.textContent ?? '').toBe('');
  if (state === 'error') { expect(row.querySelector('.call__tag')).toHaveTextContent(/failed/i); }
  if (state === 'unknown') { expect(row).toHaveTextContent(/result unknown/i); }
  if (state === 'stopped') { expect(row).toHaveTextContent(/stopped/i); }
});
