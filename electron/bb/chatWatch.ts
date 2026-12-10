import type { BbBackend } from './backend';
import type { BbSession } from './bootstrap';
import type { BbChatBinding } from './chatBindings';
import type { BbLiveAssistantText } from '../../frontend/src/api/bbChat';
import { createLiveAssistantText, LIVE_TEXT_EVENTS } from './chatLiveText';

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
    const text = createLiveAssistantText(threadId);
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
          if (changed && update) { invalidate(id, update); }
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
