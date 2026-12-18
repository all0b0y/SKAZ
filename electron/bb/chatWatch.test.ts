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
      await vi.advanceTimersByTimeAsync(500);
      expect(notify).toHaveBeenCalledTimes(1);
      watch.stop();
      expect(unsubscribe).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });
});

it('emits the leading step and coalesces a 30-step, 20-second turn at the snapshot boundary', async () => {
  vi.useFakeTimers();
  let change: (value: unknown) => void = vi.fn();
  const session = { libraryId: 'lib', hostId: 'host', projectId: 'project', client: {
    subscribe({ event, callback }: { event: string; callback: (value: unknown) => void }) {
      if (event === 'thread:changed') { change = callback; }
      return () => {};
    },
    threads: { async get() { return { id: 'thread', projectId: 'project', providerId: 'codex', status: 'active' }; },
      events: { async list() { return []; }, async wait() { return null; } } },
  } };
  const request = vi.fn().mockResolvedValue({ library_id: 'lib', chat_id: 'chat', project_id: 'project',
    host_id: 'host', thread_id: 'thread', provider_id: 'codex', archived_at_ms: null });
  const notices = vi.fn(() => Date.now());
  const watch = createBbChatWatch({ getSession: () => session }, { request }, notices);
  function send(...types: Array<string>) { change({ id: 'thread', metadata: { eventTypes: types } }); }
  try {
    await watch.watch('chat');
    const start = Date.now();
    for (let tick = 0; tick < 200; tick++) {
      // Thirty starts, intermediate progress, and duplicated metadata within a single turn.
      send(Math.floor(tick * 30 / 200) === Math.floor((tick - 1) * 30 / 200) ? 'item/toolCall/progress' : 'item/started');
      if (!tick) { expect(notices).toHaveBeenCalledWith('chat', undefined, ['steps']); }
      send('item/agentMessage/delta');
      await vi.advanceTimersByTimeAsync(100);
    }
    // A trailing flush at 20 s belongs to the following window.
    const at = notices.mock.results.map(r => Number(r.value) - start).filter(time => time < 20_000);
    expect(at.length).toBeLessThanOrEqual(40);
    expect(at.length).toBeGreaterThan(1);
    expect(at.slice(1).every((time, i) => time - at[i]! >= 500)).toBe(true);
    notices.mockClear();
    send('turn/plan/updated');
    send('item/started');
    expect(notices).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(500);
    expect(notices).toHaveBeenCalledWith('chat', undefined, ['plan', 'steps']);
    send('system/interaction/lifecycle');
    expect(notices).toHaveBeenLastCalledWith('chat', undefined, ['interactions']);
    change({ id: 'thread', metadata: { hasPendingInteraction: true } });
    expect(notices).toHaveBeenLastCalledWith('chat', undefined, expect.arrayContaining(['interactions', 'state']));
    for (const type of ['turn/completed', 'provider/error', 'system/error']) {
      notices.mockClear();
      send(type);
      expect(notices).toHaveBeenCalledWith('chat', undefined, ['state']);
    }
    notices.mockClear();
    change({ id: 'thread', metadata: { statusChange: { status: 'idle' } } });
    expect(notices).toHaveBeenCalledWith('chat', undefined, ['state']);
    send('item/toolCall/progress');
    watch.stop();
    await vi.advanceTimersByTimeAsync(500);
    expect(notices).toHaveBeenCalledTimes(1);
  } finally { watch.stop(); vi.useRealTimers(); }
});

it('watches only the foreground turn for SKAZ product decisions and never relays their contents', async () => {
  let send: (value: unknown) => void = vi.fn();
  const session = { libraryId: 'lib', hostId: 'host', projectId: 'project', client: {
    subscribe({ event, callback }: { event: string; callback: (value: unknown) => void }) {
      if (event === 'thread:changed') { send = callback; }
      return () => {};
    },
    threads: { async get() { return { id: 'thread', projectId: 'project', providerId: 'codex', status: 'idle' }; },
      events: { async list() { return []; }, async wait() { return null; } } },
  } };
  const polls: Array<{ path: string; signal: AbortSignal; respond: (value: unknown) => void }> = [];
  const request = vi.fn().mockImplementation((_method: string, path: string, _body: unknown, signal: AbortSignal) => {
    if (path.includes('/bindings/')) {
      return Promise.resolve({ library_id: 'lib', chat_id: path.split('/').at(-1), project_id: 'project',
        host_id: 'host', thread_id: 'thread', provider_id: 'codex', archived_at_ms: null });
    }
    return new Promise(resolve => { polls.push({ path, signal, respond: resolve }); });
  });
  const notice = vi.fn();
  const watch = createBbChatWatch({ getSession: () => session }, { request }, notice);
  const change = (type: string) => send({ id: 'thread', metadata: { eventTypes: [type] } });
  try {
    await watch.watch('chat');
    expect(polls).toHaveLength(0);
    change('turn/started');
    change('turn/started');
    notice.mockClear();
    expect(polls.map(p => p.path)).toEqual(['/kb/internal/bb/product/chat/changes?after=0']);
    polls[0]!.respond({ cursor: 42, changed: false });
    await vi.waitFor(() => expect(polls).toHaveLength(2));
    expect(notice).not.toHaveBeenCalled();
    expect(polls[1]!.path).toBe('/kb/internal/bb/product/chat/changes?after=42');
    polls[1]!.respond({ cursor: 43, changed: true, extra: 'must stay in main' });
    await vi.waitFor(() => expect(polls).toHaveLength(3));
    expect(notice.mock.calls).toEqual([['chat', undefined, ['product']]]);
    change('turn/completed');
    expect(polls[2]!.signal.aborted).toBe(true);
    change('turn/started');
    await watch.watch('other');
    expect(polls[3]!.signal.aborted).toBe(true);
    notice.mockClear();
    polls[3]!.respond({ cursor: 44, changed: true });
    await Promise.resolve();
    expect(notice).not.toHaveBeenCalled();
    change('turn/started');
    await watch.watch(null);
    expect(polls[4]!.signal.aborted).toBe(true);
  } finally { watch.stop(); }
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
    expect(list).toHaveBeenNthCalledWith(1, expect.objectContaining({ types: ['turn/started', 'turn/completed'], limit: 10 }));
    expect(list).toHaveBeenNthCalledWith(2, expect.objectContaining({ order: 'asc', afterSeq: 49 }));
    expect(list).toHaveBeenNthCalledWith(3, expect.objectContaining({ order: 'asc', afterSeq: 149 }));
    expect(received).toHaveBeenLastCalledWith('chat', expect.objectContaining({ items: [expect.objectContaining({ text: 'a'.repeat(99) + 'b' })] }));
    tail = [...tail, stored('item/agentMessage/delta', 151, { itemId: 'prose', delta: 'c' })];
    changed?.({ id: threadId, metadata: { eventTypes: ['item/agentMessage/delta'] } });
    await vi.waitFor(() => expect(received).toHaveBeenCalledTimes(3));
    expect(received).toHaveBeenLastCalledWith('chat', expect.objectContaining({ items: [expect.objectContaining({ text: 'a'.repeat(99) + 'bc' })] }));
  } finally { watch.stop(); }
});
