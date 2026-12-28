// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { createBbChatWatch } from '../chatWatch';

const binding = {
  library_id: 'library', project_id: 'project', host_id: 'host',
  chat_id: 'chat', thread_id: 'thread', provider_id: 'codex', archived_at_ms: null,
};
const thread = { id: 'thread', projectId: 'project', providerId: 'codex', status: 'idle' };

function setup(request = vi.fn().mockResolvedValue(binding)) {
  const subscriptions = new Map<string, (event: unknown) => void>();
  const notices = vi.fn();
  const list = vi.fn().mockResolvedValue([]);
  const session = {
    libraryId: 'library', projectId: 'project', hostId: 'host',
    client: {
      subscribe({ event, callback }: { event: string; callback: (value: unknown) => void }) {
        subscriptions.set(event, callback);
        return () => { subscriptions.delete(event); };
      },
      threads: { get: async () => thread, events: { list, wait: async () => null } },
    },
  };
  const watch = createBbChatWatch({ getSession: () => session }, { request }, notices);
  return { watch, subscriptions, notices, list, request };
}

it('restores a visible chat watch after a temporary first binding read failure', async () => {
  vi.useFakeTimers();
  const request = vi.fn().mockRejectedValueOnce(new Error('Python temporarily unavailable')).mockResolvedValue(binding);
  const { watch, subscriptions, notices } = setup(request);
  try {
    await watch.watch('chat').catch(() => undefined);
    await vi.advanceTimersByTimeAsync(10_000);
    subscriptions.get('thread:changed')?.({ id: 'thread', metadata: { eventTypes: ['turn/completed'] } });
    expect(notices.mock.calls.some(([id, update]) => id === 'chat' && !update)).toBe(true);
  } finally { watch.stop(); vi.useRealTimers(); }
});

it('reconciles a turn that finished between the first snapshot and installation of the watch', async () => {
  let ready!: (value: typeof binding) => void;
  const { watch, list, notices } = setup(vi.fn(() => new Promise(resolve => { ready = resolve; })));
  try {
    const opening = watch.watch('chat');
    // The first renderer snapshot saw no turn. It starts and finishes here,
    // before a thread or connection listener exists on this already connected client.
    list.mockResolvedValue([{ type: 'turn/completed', threadId: 'thread', seq: 3,
      scope: { kind: 'turn', turnId: 'quick' }, data: { status: 'completed' } }]);
    ready(binding);
    await opening;
    await Promise.resolve();
    expect(notices.mock.calls.some(([id, update]) => id === 'chat' && !update)).toBe(true);
  } finally { watch.stop(); }
});

it('uses no timer-driven traffic for a settled chat during a minute', async () => {
  vi.useFakeTimers();
  const { watch, list, notices, request } = setup();
  try {
    await watch.watch('chat');
    await vi.advanceTimersByTimeAsync(60_000);
    expect([request.mock.calls.length, list.mock.calls.length, notices.mock.calls.length]).toEqual([1, 1, 0]);
  } finally { watch.stop(); vi.useRealTimers(); }
});

it.each([
  ['the snapshot has already shown this answer', 3, false],
  ['the answer ended after the snapshot', 2, true],
])('re-reads an opened chat only when needed: %s', async (_name, seen, expected) => {
  const { watch, list, notices } = setup();
  list.mockResolvedValue([{ type: 'turn/completed', threadId: 'thread', seq: 3,
    scope: { kind: 'turn', turnId: 'quick' }, data: { status: 'completed' } }]);
  try {
    await watch.watch('chat', seen);
    await new Promise(resolve => { setTimeout(resolve, 20); });
    expect(notices.mock.calls.some(([id, update]) => id === 'chat' && !update)).toBe(expected);
  } finally { watch.stop(); }
});

it('stops trying to subscribe when the user leaves the chat', async () => {
  vi.useFakeTimers();
  const request = vi.fn().mockRejectedValue(new Error('Python temporarily unavailable'));
  const { watch } = setup(request);
  try {
    await watch.watch('chat').catch(() => undefined);
    await watch.watch(null);
    const before = request.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(request.mock.calls.length).toBe(before);
  } finally { watch.stop(); vi.useRealTimers(); }
});
