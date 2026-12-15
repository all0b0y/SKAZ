import type { BbBackend } from './backend';
import type { BbSession } from './bootstrap';
import type { BbChatBinding } from './chatBindings';
import type { BbLiveAssistantText } from '../../frontend/src/api/bbChat';
import { createLiveAssistantText, LIVE_TEXT_EVENTS } from './chatLiveText';

type TimingSink = (items: Array<{ metric: string; ms: number }>) => void;
let timingSink: TimingSink | undefined;
/** Optional desktop sink. This module also runs in plain Node without Electron. */
export function setChatTimingSink(sink?: TimingSink): void { timingSink = sink; }
const suffix = { codex: 'codex', 'acp-hermes-agent': 'hermes', 'acp-opencode': 'opencode' } as const;
type Provider = keyof typeof suffix;

type Stages = {
  released?: { at: number; contextMs: number };
  stop?: number;
};
// The owner is the active SDK client. Keep outstanding clocks bounded even
// when a user closes a tab before its first text. No clock starts a timer.
type ChatOwner = { threads: { get(input: { threadId: string }): Promise<{ id: string }> } };
const clocks = new WeakMap<ChatOwner, Map<string, Stages>>();
function stages(client: ChatOwner, threadId: string): Stages {
  let threads = clocks.get(client);
  if (!threads) { threads = new Map(); clocks.set(client, threads); }
  const found = threads.get(threadId);
  if (found) {return found;}
  if (threads.size >= 64) {
    const oldest = threads.keys().next();
    if (!oldest.done) { threads.delete(oldest.value); }
  }
  const next: Stages = {};
  threads.set(threadId, next);
  return next;
}

function timing(name: string, ms: number) {
  if (!timingSink || !Number.isFinite(ms) || ms < 0 || ms > 86_400_000) {return;}
  try { timingSink([{ metric: name, ms }]); } catch { /* Diagnostics never affect chat delivery. */ }
}

/** Measure through release of the final payload, excluding the placeholder.
 * Queued follow-ups and plan steering cannot be matched to a new turn yet. */
export function releasingChatInput(client: ChatOwner, threadId: string, began: number, idle: boolean) {
  if (!timingSink) {return;}
  const contextMs = performance.now() - began;
  if (idle) {stages(client, threadId).released = { at: Date.now(), contextMs };}
  timing('P09', contextMs);
}

export function stoppingChat(client: ChatOwner, threadId: string, provider: Provider) {
  if (!timingSink) {return;}
  const trace = stages(client, threadId);
  const start = Date.now();
  trace.stop = start;
  return (status?: string) => {
    if (trace.stop !== start) {return;}
    if (status === 'idle' || status === 'stopped') {
      timing('P14.' + suffix[provider], Date.now() - start);
      trace.stop = undefined;
    } else if (status === undefined) {trace.stop = undefined;}
  };
}

function eventClock(value: unknown, threadId: string) {
  if (!value || typeof value !== 'object' || !('threadId' in value) || value.threadId !== threadId ||
      !('createdAt' in value) || typeof value.createdAt !== 'number' || !Number.isSafeInteger(value.createdAt) ||
      !('data' in value) || !value.data || typeof value.data !== 'object' ||
      ('parentToolCallId' in value.data && value.data.parentToolCallId !== undefined && value.data.parentToolCallId !== null) ||
      !('scope' in value) || !value.scope || typeof value.scope !== 'object' ||
      !('kind' in value.scope) || value.scope.kind !== 'turn' ||
      !('turnId' in value.scope) || typeof value.scope.turnId !== 'string' || !('type' in value)) {return;}
  return { type: value.type, at: value.createdAt, turn: value.scope.turnId };
}

/** Add numeric clocks after the normal BB fragment validator has accepted an event. */
export function createTimedAssistantText(client: ChatOwner, threadId: string, providerId: Provider) {
  const text = createLiveAssistantText(threadId);
  let measured: { turn: string; startedAt: number; contextMs: number; dispatchedAt: number } | undefined;
  const subscribedAt = Date.now();
  let eventAt: number | undefined;
  const provider = suffix[providerId];
  const accept = (event: unknown) => {
    const cursor = text.cursor;
    const changed = text.accept(event);
    if (!timingSink || text.cursor === cursor) {return changed;}
    const stamp = eventClock(event, threadId);
    if (!stamp) {return changed;}
    const trace = clocks.get(client)?.get(threadId);
    if (stamp.type === 'turn/started') {
      measured = undefined;
      eventAt = undefined;
      if (trace?.released && stamp.at >= trace.released.at) {
        const { at, contextMs } = trace.released;
        trace.released = undefined;
        measured = { turn: stamp.turn, startedAt: stamp.at, dispatchedAt: at, contextMs };
        // BB exposes a native turn start, not a process-launch timestamp.
        timing('P10.' + provider, stamp.at - at);
      }
    } else if (stamp.type === 'turn/completed') {
      if (trace?.stop !== undefined && stamp.at >= trace.stop) {
        timing('P14.' + provider, stamp.at - trace.stop);
        trace.stop = undefined;
      }
      if (measured?.turn === stamp.turn) {measured = undefined;}
    } else if (changed) {eventAt = stamp.at;}
    return changed;
  };
  function snapshot() {
    const update = text.snapshot();
    if (!update) { return; }
    if (eventAt !== undefined && eventAt >= subscribedAt) {Object.assign(update, { eventAt });}
    const first = update.items[0];
    if (measured && update.turnId === measured.turn && first) {
      // This is the first non-empty, top-level assistant text. Any
      // provider tools or waits before the first prose are included.
      timing('P11.' + provider, first.createdAt - measured.startedAt);
      Object.assign(update, { dispatchedAt: measured.dispatchedAt, contextMs: measured.contextMs });
      measured = undefined;
    }
    return update;
  }
  return { get cursor() { return text.cursor; }, accept, snapshot };
}

type WatchSession = Pick<BbSession, 'libraryId' | 'projectId' | 'hostId'> & {
  client: Pick<BbSession['client'], 'subscribe'> & {
    threads: Pick<BbSession['client']['threads'], 'get' | 'events'>;
  };
};

function array(value: unknown): value is ReadonlyArray<unknown> { return Array.isArray(value); }

function eventTypes(value: unknown, threadId: string): ReadonlyArray<unknown> {
  if (!value || typeof value !== 'object' || !('id' in value) || value.id !== threadId || !('metadata' in value)) { return []; }
  const meta = value.metadata;
  return meta && typeof meta === 'object' && 'eventTypes' in meta && Array.isArray(meta.eventTypes) ? meta.eventTypes : [];
}

/** One foreground native conversation. Normal updates re-read the authorized snapshot. */
export function createBbChatWatch(bootstrap: { getSession(): WatchSession | undefined }, backend: BbBackend,
  invalidate: (id: string, text?: BbLiveAssistantText) => void) {
  let revision = 0;
  let active: { id: string; session: WatchSession; unsubscribe: () => void } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function stop() {
    revision++;
    clearTimeout(timer);
    timer = undefined;
    active?.unsubscribe();
    active = undefined;
  }
  async function watch(id: string | null) {
    const session = bootstrap.getSession();
    if (session && active?.session === session && active.id === id) { return; }
    stop();
    if (!session || !id) { return; }
    const generation = revision;
    const row = await backend.request<BbChatBinding>('GET', '/kb/internal/bb/bindings/' + id);
    if (generation !== revision || bootstrap.getSession() !== session || row.chat_id !== id
      || row.archived_at_ms !== null || row.project_id !== session.projectId || row.host_id !== session.hostId || row.library_id !== session.libraryId) { return; }
    const notify = () => {
      if (timer || revision !== generation || bootstrap.getSession() !== session) { return; }
      timer = setTimeout(() => {
        timer = undefined;
        if (revision === generation && bootstrap.getSession() === session) { invalidate(id); }
      }, 100);
    };
    const threadId = row.thread_id;
    const thread = await session.client.threads.get({ threadId });
    const current = () => revision === generation && bootstrap.getSession() === session;
    if (!current() || thread.id !== threadId || thread.projectId !== row.project_id || thread.providerId !== row.provider_id
      || thread.visibility === 'hidden' || typeof thread.archivedAt === 'number' || typeof thread.deletedAt === 'number') { return; }

    const controller = new AbortController();
    const text = createTimedAssistantText(session.client, threadId, row.provider_id);
    let pulling = false;
    let queued = false;
    const pull = async () => {
      if (!current()) { return; }
      queued = true;
      if (pulling) { return; }
      pulling = true;
      try {
        for (let page = 0; queued && current() && page < 12; page += 1) {
          queued = false;
          if (text.cursor === undefined) {
            // Find the active turn first. A long line can push its opening events out
            // of a newest page, and an idle chat requires no historical text scan.
            const lastTurn = await session.client.threads.events.list({ threadId, types: ['turn/started', 'turn/completed'],
              order: 'desc', limit: 1, signal: controller.signal });
            if (!current() || !array(lastTurn) || !lastTurn.length) { return; }
            const first = lastTurn[0];
            text.accept(first);
            if (first && typeof first === 'object' && 'type' in first && first.type === 'turn/completed') { continue; }
          }
          const cursor = text.cursor;
          if (cursor === undefined) { return; }
          const rows = await session.client.threads.events.list({ threadId, types: LIVE_TEXT_EVENTS,
            afterSeq: cursor, order: 'asc', limit: 100, signal: controller.signal });
          if (!current() || !array(rows)) { return; }
          let changed = false;
          for (const event of rows) { changed = text.accept(event) || changed; }
          const update = text.snapshot();
          if (changed && update) {
            invalidate(id, update);
          }
          // A completed turn is always reconciled through the normal snapshot.
          if (changed && !update) { notify(); }
          queued ||= rows.length === 100 && text.cursor !== cursor;
        }
      } catch {
        queued = false;
        if (current()) { notify(); }
      } finally {
        pulling = false;
        if (queued && current()) { setTimeout(() => void pull(), 0); }
      }
    };
    const releaseChange = session.client.subscribe({ event: 'thread:changed', threadId, callback(event) {
      const types = eventTypes(event, threadId);
      if (types.some((type) => typeof type === 'string' && LIVE_TEXT_EVENTS.includes(type))) { void pull(); }
      if (types.length !== 1 || types[0] !== 'item/agentMessage/delta') { notify(); }
    } });
    const releaseConnection = session.client.subscribe({ event: 'realtime:connection', callback(event) {
      if (event && typeof event === 'object' && 'state' in event && event.state === 'connected') { void pull(); }
    } });
    active = { id, session, unsubscribe() { controller.abort(); releaseConnection(); releaseChange(); } };
    void pull();
  }
  return { watch, stop };
}
