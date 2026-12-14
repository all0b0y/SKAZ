import type { BridgeApi } from '../../api/bridge';
import type { KbChatSummary } from '../../api/kb/types.gen';
import type { KbClient } from '../api/client';
import type { PageCursor } from '../ui/cursorPage';

type Filter = 'all' | 'pinned' | 'recording' | 'archived';
interface Search {
  query?: string;
  filter?: Filter;
  folder?: string;
  cursor?: PageCursor;
  limit: number;
}

function nextTo(chat: KbChatSummary): PageCursor { return { after_key: chat.updated_at, after_id: chat.id }; }

function compare(left: string, right: string) { return left < right ? -1 : left === right ? 0 : 1; }
function follows(chat: KbChatSummary, cursor?: PageCursor) {
  return !cursor || chat.updated_at < cursor.after_key || (chat.updated_at === cursor.after_key && chat.id < cursor.after_id);
}

/** The archive endpoint returns the newest N. Grow that window until we have a full filtered page. */
async function archivePage(client: KbClient, { cursor, query, folder, limit }: Search) {
  for (let size = limit; ; size *= 2) {
    const { chats } = await client.call('GET /kb/chats/archived', { query: { limit: size } });
    const rows = chats.filter((chat) => follows(chat, cursor) && (!folder || chat.folder_ids.includes(folder))
      && (!query || [chat.title, chat.last_preview].some((text) => text.toLowerCase().includes(query.toLowerCase()))));
    if (chats.length < size || rows.length >= limit) { return rows.slice(0, limit); }
  }
}

export async function chatDirectory(client: KbClient, dispatch: BridgeApi['bbChat'], search: Search): Promise<Array<KbChatSummary>> {
  const { query, filter = 'all', folder, cursor, limit } = search;
  const legacy = (after?: PageCursor, storedOnly?: boolean) => client.call('GET /kb/chats', { query: { q: query || undefined,
    filter: filter === 'archived' ? 'all' : filter, folder_id: folder || undefined, paged: true, limit,
    legacy_only: storedOnly, ...after } });
  if (!dispatch) { return filter === 'archived' ? archivePage(client, search) : legacy(cursor); }
  const data = await dispatch({ op: 'list', search: query || undefined, includeArchived: filter === 'archived' }).catch(() => null);
  if (data?.kind !== 'list') {
    if (filter !== 'archived') { return legacy(cursor, true); }
    throw new Error(data?.kind === 'error' ? data.message : 'The agent service could not open its archive.');
  }
  const first = filter === 'archived' ? [] : await legacy(cursor);
  const bound = new Set(data.boundChatIds);
  let native = data.chats;
  if (filter === 'archived') {
    const active = await dispatch({ op: 'list' });
    if (active.kind !== 'list') { throw new Error('Couldn’t check archived conversations.'); }
    const activeIds = new Set(active.chats.map(({ id }) => id));
    native = native.filter(({ id }) => !activeIds.has(id)).map((chat) => ({ ...chat, archived: true }));
  }
  const rows = native.filter((chat) => follows(chat, cursor) && (!folder || chat.folder_ids.includes(folder))
    && (filter !== 'pinned' || chat.pinned) && (filter !== 'recording' || chat.recording_material_id));
  if (filter === 'archived') {
    rows.push(...(await archivePage(client, search)).filter(({ id }) => !bound.has(id)));
  }
  let page = first;
  let after = cursor;
  // The Python table also contains one metadata row per SDK binding. Skip those rows before
  // applying the common page limit. A page containing only bindings can precede older history.
  let legacyCount = 0;
  while (page.length > 0) {
    for (const chat of page) {
      if (!bound.has(chat.id)) { rows.push(chat); legacyCount++; }
    }
    const tail = page.at(-1);
    if (!tail) { break; }
    if (legacyCount >= limit || page.length < limit || !follows(tail, after)) { break; }
    after = nextTo(tail);
    page = await legacy(after);
  }
  return rows.sort((a, b) => compare(b.updated_at, a.updated_at) || compare(b.id, a.id)).slice(0, limit);
}
