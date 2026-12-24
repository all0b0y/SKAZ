import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { get, go, invalidate } from '../core';
import { seeProblems, useProblems } from '../materials/problems';
import { resetQueue } from '../materials/queue';
import { Problems } from './Problems';

vi.mock('../core', async () => ({...await import('../shared/network'), Icon: () => null, get: vi.fn(), go: vi.fn()}));

const counted = (counts: Record<string, number>) => vi.mocked(get).mockResolvedValue({items:[], more:false, counts});
afterEach(() => {cleanup();resetQueue();invalidate('');seeProblems(0);vi.resetAllMocks();});

it('shows every stopped file in one notice, without the ones that only read badly', async () => {
  counted({failed:2, paused:1, ocr:4, changed:3, ready:90});
  render(<Problems/>);
  await screen.findByText('Import failed');
  expect(screen.getByRole('heading').parentElement?.textContent).toContain('3 files stopped');
  expect(screen.queryByText(/ocr|changed/i)).toBeNull();
  act(() => {window.dispatchEvent(new CustomEvent('paper:intake-status',
    {detail:{key:'x', name:'Broken.pdf', folder:'Inbox', stage:'rejected', info:'The file is damaged.'}}));});
  await screen.findByText('The file is damaged.');
  expect(screen.getAllByRole('listitem')).toHaveLength(3);
  fireEvent.click(screen.getByLabelText('Dismiss Broken.pdf'));
  expect(screen.queryByText('Broken.pdf')).toBeNull();
  fireEvent.click(screen.getAllByText('Show')[1]!);
  expect(go).toHaveBeenCalledWith('materials', {st:'paused'});
});

it('marks the bell only for a problem that was not seen yet', async () => {
  counted({failed:2});
  const {result} = renderHook(() => useProblems(true));
  await waitFor(() => expect(result.current.fresh).toBe(true));
  act(() => seeProblems(2));
  expect(result.current).toMatchObject({fresh:false, total:2});
  counted({failed:1});
  act(() => invalidate('materials'));
  await waitFor(() => expect(result.current.total).toBe(1));
  counted({failed:2});
  act(() => invalidate('materials'));
  await waitFor(() => expect(result.current.fresh).toBe(true));
});
