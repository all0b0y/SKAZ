import { describe, expect, it, vi } from 'vitest';
import { createBbChatWatch } from './chatWatch';

describe('chat invalidations', () => {
  it('coalesces SDK changes and drops events after switching libraries', async () => {
    vi.useFakeTimers();
    try {
      let receive = vi.fn<() => void>();
      const unsubscribe = vi.fn();
      const session = { libraryId: 'lib', hostId: 'host', projectId: 'project',
        client: {
          subscribe: ({ event, callback }: { event: string; callback: (event: unknown) => void }) => {
            if (event === 'thread:changed') { receive = vi.fn(() => callback({})); return unsubscribe; }
            return () => {};
          },
          threads: { async get() { return { id: 'thread', projectId: 'project', providerId: 'codex', status: 'idle' }; },
            events: { async list() { return []; }, async wait() { return null; } } },
        },
      };
      let active: typeof session | undefined = session;
      const notify = vi.fn();
      const request = vi.fn().mockResolvedValue({ library_id: 'lib', chat_id: 'chat', project_id: 'project',
        host_id: 'host', thread_id: 'thread', provider_id: 'codex', archived_at_ms: null });
      const watch = createBbChatWatch({ getSession: () => active }, { request }, notify);
      await watch.watch('chat');
      receive();
      receive();
      await vi.advanceTimersByTimeAsync(100);
      expect(notify.mock.calls).toEqual([['chat']]);
      receive();
      active = undefined;
      await vi.advanceTimersByTimeAsync(100);
      expect(notify).toHaveBeenCalledTimes(1);
      watch.stop();
      expect(unsubscribe).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });
});

it('reopens an already-running turn from its lifecycle boundary and streams only new cursor rows', async () => {
  const threadId = 'thread';
  let changed: ((value: unknown) => void) | undefined;
  const stored = (type: string, seq: number, data: { itemId?: string; delta?: string; item?: { id: string; type: string } } = {}) =>
    ({ type, threadId, seq, createdAt: 3000 + seq, scope: { kind: 'turn', turnId: 'live' }, data });
  let tail = [stored('item/started', 50, { item: { type: 'agentMessage', id: 'prose' } }),
    ...Array.from({ length: 99 }, (_, i) => stored('item/agentMessage/delta', 51 + i, { itemId: 'prose', delta: 'a' })),
    stored('item/agentMessage/delta', 150, { itemId: 'prose', delta: 'b' })];
  const list = vi.fn(async ({ order, afterSeq, limit }: { order?: 'asc' | 'desc'; afterSeq?: number; limit?: number }) =>
    order === 'desc' ? [stored('turn/started', 49)] : tail.filter(({ seq }) => seq > (afterSeq ?? 0)).slice(0, limit));
  const request = vi.fn().mockResolvedValue({ library_id: 'lib', chat_id: 'chat', project_id: 'project',
    host_id: 'host', thread_id: threadId, provider_id: 'codex', archived_at_ms: null });
  const received = vi.fn();
  const session = { libraryId: 'lib', hostId: 'host', projectId: 'project', client: {
    subscribe({ event, callback }: { event: string; callback: (value: unknown) => void }) {
      if (event === 'thread:changed') { changed = callback; }
      return () => {};
    },
    threads: { async get() { return { id: threadId, projectId: 'project', providerId: 'codex', status: 'running' }; },
      events: { list, async wait() { return null; } } },
  } };
  const watch = createBbChatWatch({ getSession: () => session }, { request }, received);
  try {
    await watch.watch('chat');
    await vi.waitFor(() => expect(received).toHaveBeenCalledTimes(2));
    expect(list).toHaveBeenNthCalledWith(1, expect.objectContaining({ types: ['turn/started', 'turn/completed'], limit: 1 }));
    expect(list).toHaveBeenNthCalledWith(2, expect.objectContaining({ order: 'asc', afterSeq: 49 }));
    expect(list).toHaveBeenNthCalledWith(3, expect.objectContaining({ order: 'asc', afterSeq: 149 }));
    expect(received).toHaveBeenLastCalledWith('chat', expect.objectContaining({ items: [expect.objectContaining({ text: 'a'.repeat(99) + 'b' })] }));
    tail = [...tail, stored('item/agentMessage/delta', 151, { itemId: 'prose', delta: 'c' })];
    changed?.({ id: threadId, metadata: { eventTypes: ['item/agentMessage/delta'] } });
    await vi.waitFor(() => expect(received).toHaveBeenCalledTimes(3));
    expect(received).toHaveBeenLastCalledWith('chat', expect.objectContaining({ items: [expect.objectContaining({ text: 'a'.repeat(99) + 'bc' })] }));
  } finally { watch.stop(); }
});
