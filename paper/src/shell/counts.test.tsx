import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import type { Section } from '../core';
import { invalidate } from '../shared/network';
import { useCounts } from './counts';

const api = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('../core', async () => ({ ...await import('../shared/network'), get: api.get }));
vi.mock('../explore/data', () => ({ running: () => false }));

let materials = 0;
beforeEach(() => {
  materials = 2;
  window.requestIdleCallback = callback => window.setTimeout(() => callback({ didTimeout: false, timeRemaining: () => 1 }));
  window.cancelIdleCallback = id => window.clearTimeout(id);
  api.get.mockReset().mockImplementation(async (path: string) => {
    if (path.endsWith('/materials/stats')) {return { total: materials };}
    if (path.endsWith('/wiki/paper/stats')) {return { counts: { concept: 3, note: 1 } };}
    if (path.endsWith('/findings')) {return { origin_counts: { all: 0 } };}
    return { ready: 6 };
  });
  invalidate('');
});
const asked = (path: string) => api.get.mock.calls.filter(([url]) => url === path).length;

it('waits for the first screen, then counts each section once and leaves out what is not there', async () => {
  const { result } = renderHook(() => useCounts(true, 'chats'));
  expect(api.get).not.toHaveBeenCalled();
  await waitFor(() => expect(result.current).toEqual({ materials: 2, wiki: 4, explore: undefined, study: 6 }));
  expect(api.get).toHaveBeenCalledTimes(4);
});

it('reads a number again when its section opens, since an agent can add to the library unannounced', async () => {
  const { result, rerender } = renderHook((section: Section) => useCounts(true, section), { initialProps: 'chats' });
  await waitFor(() => expect(result.current.materials).toBe(2));
  materials = 3;
  act(() => rerender('materials'));
  await waitFor(() => expect(result.current.materials).toBe(3));
  expect(asked('/kb/paper/materials/stats')).toBe(2);
  expect(asked('/kb/study/overview')).toBe(1);
});
