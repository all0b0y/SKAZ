import type { BbBackend } from './backend';
import type { BbSession } from './bootstrap';
import type { BbChatBinding } from './chatBindings';

type WatchSession = Pick<BbSession, 'libraryId' | 'projectId' | 'hostId'> & {
  client: Pick<BbSession['client'], 'subscribe'>;
};

/** Desktop has one visible conversation. Notify it to re-read the authorized snapshot, with no SDK payload. */
export function createBbChatWatch(bootstrap: { getSession(): WatchSession | undefined }, backend: BbBackend, invalidate: (id: string) => void) {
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
    const unsubscribe = session.client.subscribe({ event: 'thread:changed', threadId: row.thread_id, callback: notify });
    active = { id, session, unsubscribe };
  }
  return { watch, stop };
}
