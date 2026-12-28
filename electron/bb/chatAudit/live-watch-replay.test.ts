// @vitest-environment node
// Found live on 28 December 2026: the window never showed the agent's answer or question. The real
// client repeats its last connection state to every new listener. The watch took that as a restored
// connection and subscribed again, in an endless circle.
import { expect, it, vi } from 'vitest';
import { createBbChatWatch } from '../chatWatch';

type Connection = { state: 'connecting' | 'connected' | 'disconnected'; reconnected: boolean };
const binding = {
  library_id: 'library', project_id: 'project', host_id: 'host',
  chat_id: 'chat', thread_id: 'thread', provider_id: 'codex', archived_at_ms: null,
};

/** Listeners behave as in bb-app: the last connection state is replayed in a microtask. */
function setup(first: Connection | null) {
  let last = first;
  const connection = new Set<(event: unknown) => void>();
  const changes = new Set<(event: unknown) => void>();
  const notices = vi.fn();
  // The fuse keeps an endless circle from eating the memory: the count below still fails the test.
  let requests = 0;
  const request = vi.fn().mockImplementation(() => ++requests > 20 ? new Promise(() => {}) : Promise.resolve(binding));
  const session = { libraryId: 'library', projectId: 'project', hostId: 'host', client: {
    subscribe({ event, callback }: { event: string; callback: (value: unknown) => void }) {
      const list = event === 'realtime:connection' ? connection : changes;
      list.add(callback);
      const replay = event === 'realtime:connection' ? last : null;
      if (replay) { queueMicrotask(() => { if (list.has(callback) && last === replay) { callback(replay); } }); }
      return () => { list.delete(callback); };
    },
    threads: { get: async () => ({ id: 'thread', projectId: 'project', providerId: 'codex', status: 'idle' }),
      events: { list: vi.fn().mockResolvedValue([]), wait: async () => null } },
  } };
  const watch = createBbChatWatch({ getSession: () => session }, { request }, notices);
  return { watch, notices, request, connection, changes,
    emit(event: Connection) { last = event; const now = Array.from(connection); for (const callback of now) { callback(event); } },
    change(type: string) { const now = Array.from(changes); for (const callback of now) { callback({ id: 'thread', metadata: { eventTypes: [type] } }); } },
  };
}
const full = (notices: ReturnType<typeof vi.fn>) => notices.mock.calls.filter(([, update]) => !update).length;

it.each([
  ['the first connection', { state: 'connected', reconnected: false }],
  ['a connection restored earlier', { state: 'connected', reconnected: true }],
] as const)('subscribes once when the client repeats %s', async (_name, state) => {
  vi.useFakeTimers();
  const f = setup(state);
  try {
    await f.watch.watch('chat');
    await vi.advanceTimersByTimeAsync(5000);
    expect([f.request.mock.calls.length, f.connection.size, f.changes.size, full(f.notices)]).toEqual([1, 1, 1, 0]);
    f.change('turn/completed');
    expect(f.notices.mock.calls).toEqual([['chat', undefined, ['state']]]);
  } finally { f.watch.stop(); vi.useRealTimers(); }
});

it('re-reads the chat once after the connection was lost and restored, and keeps delivering', async () => {
  vi.useFakeTimers();
  const f = setup({ state: 'connected', reconnected: false });
  try {
    await f.watch.watch('chat');
    await vi.advanceTimersByTimeAsync(1000);
    for (let round = 1; round <= 2; round++) {
      f.notices.mockClear();
      f.emit({ state: 'disconnected', reconnected: false });
      f.emit({ state: 'connecting', reconnected: true });
      expect(f.notices).not.toHaveBeenCalled();
      f.emit({ state: 'connected', reconnected: true });
      await vi.advanceTimersByTimeAsync(5000);
      expect([f.request.mock.calls.length, f.connection.size, f.changes.size, full(f.notices)]).toEqual([1 + round, 1, 1, 1]);
    }
    f.notices.mockClear();
    f.change('turn/started');
    expect(f.notices).toHaveBeenCalledWith('chat', undefined, ['state']);
  } finally { f.watch.stop(); vi.useRealTimers(); }
});

it('re-reads the chat when the socket opens only after the subscription', async () => {
  vi.useFakeTimers();
  const f = setup({ state: 'connecting', reconnected: false });
  try {
    await f.watch.watch('chat');
    await vi.advanceTimersByTimeAsync(100);
    f.emit({ state: 'connected', reconnected: false });
    await vi.advanceTimersByTimeAsync(5000);
    expect([f.request.mock.calls.length, f.connection.size, full(f.notices)]).toEqual([2, 1, 1]);
  } finally { f.watch.stop(); vi.useRealTimers(); }
});
