import type { PaperChatListener } from '../paperContract';
import type { BbSession } from './bootstrap';
import type { BbChatBinding } from './chatBindings';
import type { ChatSdkThread } from './chatSdk';
import { record } from './capabilityValues';

type Session = Pick<BbSession,'projectId'|'hostId'|'libraryId'> & { client: Pick<BbSession['client'],'subscribe'> };
type Binding = Pick<BbChatBinding,'thread_id'|'chat_id'|'library_id'|'host_id'|'project_id'|'provider_id'|'archived_at_ms'|'continuation_leaf_id'>;
type Thread = Pick<ChatSdkThread,'id'|'status'|'projectId'|'providerId'|'archivedAt'|'visibility'|'hasPendingInteraction'>;
export type ObserveChat = (row: Binding, thread: Thread) => void;
const starts = new Set(['client/turn/requested','turn/started']);
const ends = new Set(['turn/completed','client/turn/rejected','system/thread/interrupted','system/error','provider/error']);
const inProgress = new Set(['starting','running','active','stopping']);

/** One BB list subscription, independent of the foreground transcript and approval streams.
 * Only previously verified local chat identities can cross IPC. Events never supply content. */
export function createChatActivity(bootstrap: {
  getSession(): Session | undefined; onSessionChanged(callback: () => void): () => void;
}, invalidate: PaperChatListener, settled?: (chatId: string) => void, changedList?: (answered?: string, threadId?: string) => void) {
  // The user may leave after the initial idle snapshot, before BB accepts the send.
  const known = new Map<string, { id:string; waiting:boolean; running:boolean }>();
  const pending = new Set<string>();
  let session: Session | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let release: (()=>void) | undefined;
  function detach() {
    session = undefined;
    clearTimeout(timer);
    timer = undefined;
    pending.clear();
    known.clear();
    release?.();
    release = undefined;
  }
  function connect() {
    detach();
    const current = session = bootstrap.getSession();
    if (!current) {return;}
    const valid = () => current === session && current === bootstrap.getSession();
    function queue(id:string) {
      pending.add(id);
      // Completion and the transition to idle normally arrive as separate events.
      timer ??= setTimeout(() => {
        timer = undefined;
        if (valid()) {
          for (const key of pending) {invalidate(key, undefined, ['background']);}
          for (const chat of known.values()) {
            if (settled && pending.has(chat.id) && !chat.running && !chat.waiting) {settled(chat.id);}
          }
        }
        pending.clear();
      }, 100);
    }
    const offList = current.client.subscribe({event:'thread:changed',callback(value) {
      if (!valid()) {return;}
      const event = record(value);
      const meta = record(event?.metadata);
      const chat = typeof event?.id === 'string' && known.get(event.id);
      const completed = Array.isArray(meta?.eventTypes) && meta.eventTypes.includes('turn/completed');
      const local = meta?.projectId === undefined || meta.projectId === current.projectId;
      changedList?.(chat && completed && local ? chat.id : undefined,
        completed && local && typeof event?.id === 'string' ? event.id : undefined);
      if (!chat || !meta || (meta.projectId !== undefined && meta.projectId !== current.projectId)) {return;}
      const waiting = typeof meta.hasPendingInteraction === 'boolean' && chat.waiting !== meta.hasPendingInteraction;
      if (waiting) {chat.waiting = Boolean(meta.hasPendingInteraction);}
      const status = record(meta.statusChange)?.status;
      let changed = waiting || typeof status === 'string';
      if (Array.isArray(meta.eventTypes)) {
        for (const type of meta.eventTypes) {
          if (typeof type !== 'string' || (!starts.has(type) && !ends.has(type))) {continue;}
          chat.running = starts.has(type);
          changed = true;
        }
      }
      if (typeof status === 'string') {chat.running = inProgress.has(status);}
      if (changed) {queue(chat.id);}
    }});
    const offConnection = current.client.subscribe({event:'realtime:connection',callback(value) {
      if (!valid() || record(value)?.state !== 'connected') {return;}
      changedList?.();
      for (const chat of known.values()) {if (chat.running || chat.waiting) {changedList?.(chat.id); queue(chat.id);}}
    }});
    release = () => {offConnection();offList();};
  }
  const observe: ObserveChat = (row, thread) => {
    if (!session || session !== bootstrap.getSession() || row.library_id !== session.libraryId ||
        row.host_id !== session.hostId || row.project_id !== session.projectId || row.project_id !== thread.projectId ||
        row.provider_id !== thread.providerId || row.thread_id !== thread.id) {return;}
    if (row.archived_at_ms !== null || row.continuation_leaf_id || thread.visibility === 'hidden' ||
        typeof thread.archivedAt === 'number' || ('deletedAt' in thread && typeof thread.deletedAt === 'number')) {
      known.delete(thread.id);
      pending.delete(row.chat_id);
      return;
    }
    known.set(thread.id, {id:row.chat_id,waiting:!!thread.hasPendingInteraction,running:inProgress.has(thread.status)});
  };
  const unsubscribe = bootstrap.onSessionChanged(connect);
  connect();
  return {observe, stop() {unsubscribe();detach();}};
}
