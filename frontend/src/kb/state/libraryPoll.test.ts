import { afterEach, describe, expect, it, vi } from 'vitest';
import { KbClient } from '../api/client';
import { createFakeBridge } from '../test/fakeBridge';
import { createLibraryStore, INDEXING_POLL_MS } from './library';

afterEach(() => { vi.useRealTimers(); });

describe('Following a library scan (L4)', () => {
  it('a backend that is down is asked less and less often, not every 1.5 s forever', async () => {
    vi.useFakeTimers();
    const calls: Array<number> = [];
    let first = true;
    const fake = createFakeBridge();
    const original = fake.requestMock.getMockImplementation();
    if (!original) { throw new Error('Missing fixture request handler'); }
    fake.requestMock.mockImplementation(async (req) => {
      if (req.path !== '/kb/library') { return original(req); }
      if (first) {
        first = false;
        return { ok: true, status: 200, data: { ...fake.world.library, state: 'ready', indexing: true } };
      }
      calls.push(Date.now());
      throw new Error('offline');
    });
    const client = new KbClient(fake.bridge);
    const store = createLibraryStore(client);
    await store.getState().loadLibrary();
    await vi.advanceTimersByTimeAsync(60_000);
    const gaps = calls.slice(1).map((at, i) => at - calls[i]!);
    expect(gaps.length).toBeGreaterThan(2);
    expect(gaps[0]).toBe(INDEXING_POLL_MS * 2);
    expect(gaps.every((gap, i) => i === 0 || gap >= gaps[i - 1]!)).toBe(true);
    expect(Math.max(...gaps)).toBeLessThanOrEqual(30_000);
  });
});
