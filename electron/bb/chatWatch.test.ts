import { describe, expect, it, vi } from 'vitest';
import { createBbChatWatch } from './chatWatch';

describe('chat invalidations', () => {
  it('coalesces SDK changes and drops events after switching libraries', async () => {
    vi.useFakeTimers();
    try {
      let receive = vi.fn<() => void>();
      const unsubscribe = vi.fn();
      const session = { libraryId: 'lib', hostId: 'host', projectId: 'project',
        client: { subscribe: ({ callback }: { callback: (event: unknown) => void }) => { receive = vi.fn(() => callback({})); return unsubscribe; } },
      };
      let active: typeof session | undefined = session;
      const notify = vi.fn();
      const request = vi.fn().mockResolvedValue({ library_id: 'lib', chat_id: 'chat', project_id: 'project',
        host_id: 'host', thread_id: 'thread', archived_at_ms: null });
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
