import { act, renderHook, waitFor } from '@testing-library/react';
import { expect, it } from 'vitest';
import { PAGE_SIZE, useCursorPage } from './cursorPage';
import type { PageCursor } from './cursorPage';

it('does not resurrect the old position after filtering away and back, or accept a late response', async () => {
  let resolveOld!: (rows: Array<string>) => void;
  const page = (scope: string, cursor?: PageCursor) => {
    if (scope === 'slow') { return new Promise<Array<string>>((resolve) => { resolveOld = resolve; }); }
    const start = cursor ? Number(cursor.after_id) + 1 : 0;
    return Promise.resolve(Array.from({ length: PAGE_SIZE + 1 }, (_, i) => String(start + i)));
  };
  const hook = renderHook(({ scope }) => useCursorPage(scope, 0, true, (cursor) => page(scope, cursor),
    (id) => ({ after_key: id, after_id: id })), { initialProps: { scope: 'all' } });
  await waitFor(() => expect(hook.result.current.loaded).toBe(true));
  act(() => hook.result.current.next());
  await waitFor(() => expect(hook.result.current.rows[0]).toBe('50'));
  hook.rerender({ scope: 'slow' });
  hook.rerender({ scope: 'all' });
  await act(async () => { resolveOld(['stale']); });
  await waitFor(() => expect(hook.result.current.rows[0]).toBe('0'));
  expect(hook.result.current.number).toBe(1);
});
