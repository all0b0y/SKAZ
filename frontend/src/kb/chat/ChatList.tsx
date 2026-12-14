import { useEffect, useId, useState } from 'react';
import type { KbChatSummary } from '../../api/kb/types.gen';
import { Banner, Button, EmptyState, Icon, IconButton, Segmented, Spinner, useIconPlay } from '../ui';
import { clockOrDate, dayBucket, groupBy } from '../ui/time';
import { ActiveTab } from '../ui/ActiveTab';
import { useChats, useLibrary, useServices, useUi } from '../state/context';
import { chatDirectory } from '../state/bbChatDirectory';
import { ChatMenu } from './ChatMenu';
import { useFolderTone } from './parts';
import { useChatSelection } from './chatBatch';
import { SelectionCheckbox, SelectionHeader, SelectionHeaderProvider } from '../ui/listSelection';
import { isWaitingForUser } from '../api/permissions';
import { NEW_CHAT_KEY, sideChats } from './sideOrder';
import { FolderSelect } from '../library/folderDirectory';
import { PageControls, useCursorPage } from '../ui/cursorPage';
import { ChatMark, WaitingMark } from './ChatMark';
import { useListEntrance } from '../fx/listEntrance';
import { HalftoneArt } from '../fx/halftone/HalftoneArt';
export { WaitingMark };

function isNode(target: EventTarget): target is Node {
  return Object.prototype.isPrototypeOf.call(Node.prototype, target);
}

function useOpenChat() {
  const { chats, ui } = useServices();
  return (id: string | null) => {
    chats.getState().open(id);
    ui.getState().showCenter('chat');
  };
}

/**
 * The one «open chat» condition (FIX1 R5): the row key of the chat the centre shows — a chat id, or
 * {@link NEW_CHAT_KEY} for a new one — or null with All chats / All materials or an expanded
 * document in the centre. It drives the bridge, the row's `is-current` class, `aria-current` and
 * the mark (the open chat shows none, ChatMark.tsx).
 */
export function useOpenChatKey(): string | null {
  const currentId = useChats((s) => s.currentId);
  const allTabsClosed = useChats((s) => s.allTabsClosed);
  const center = useUi((s) => s.center);
  const docInCenter = useUi((s) => s.right !== null && s.docExpanded);
  if (center !== 'chat' || docInCenter || allTabsClosed) { return null; }
  return currentId ?? NEW_CHAT_KEY;
}

function ChatRowIcon({ chat }: { chat: KbChatSummary }) {
  const branch = useChats((s) => !!s.chats[chat.id]?.chat?.branch_of);
  return <Icon name={chat.pinned && !chat.archived ? 'pin' : branch ? 'branch' : 'chats'} size={15} className="kb-row__icon" />;
}

/** Left panel → Chats: new chat, pinned, by date (a few), "All chats · N" (decision v2/v16). */
export function ChatList({ onNavigate }: { onNavigate?: () => void } = {}) {
  const list = useChats((s) => s.list);
  const total = useChats((s) => s.listTotal);
  const load = useChats((s) => s.listLoad);
  const error = useChats((s) => s.listError);
  const center = useUi((s) => s.center);
  const { chats, client, bridge } = useServices();
  const [search, setSearch] = useState('');
  const text = search.trim();
  const [query, setQuery] = useState('');
  const changeSearch = (value: string) => {
    setSearch(value);
    if (!value.trim()) { setQuery(''); }
  };
  const root = useLibrary((s) => s.library?.root);
  useEffect(() => {
    if (!text) { return undefined; }
    const timer = window.setTimeout(() => setQuery(text), 120);
    return () => window.clearTimeout(timer);
  }, [text]);
  const searching = !!text;
  const page = useCursorPage(JSON.stringify([root, query]), list, searching && query === text,
    async (cursor, limit) => {
      // Local title and message search includes archived rows. The native directory
      // has a separate archive, so merge both ordered windows before paging.
      const [history, archive] = await Promise.all([
        chatDirectory(client, bridge.bbChat, { query, cursor, limit }),
        bridge.bbChat ? chatDirectory(client, bridge.bbChat, { query, cursor, filter: 'archived', limit }) : [],
      ]);
      const byId = new Map([...history, ...archive].map((row) => [row.id, row]));
      return [...byId.values()].sort((a, b) => b.updated_at.localeCompare(a.updated_at) || b.id.localeCompare(a.id)).slice(0, limit);
    }, (chat) => ({ after_key: chat.updated_at, after_id: chat.id }));
  const pending = searching && (query !== text || (page.loading && !page.loaded));
  const results = pending ? [] : page.rows;
  const [archived, setArchived] = useState<Array<KbChatSummary>>([]);
  const [archiveError, setArchiveError] = useState(false);
  useEffect(() => {
    if (load !== 'ready') { return; }
    let live = true;
    void chatDirectory(client, bridge.bbChat, { filter: 'archived', limit: 5 }).then((rows) => {
      if (live) { setArchived(rows); setArchiveError(false); }
    }, () => { if (live) { setArchiveError(true); } });
    return () => { live = false; };
  }, [client, bridge.bbChat, load, list]);
  const navigate = useOpenChat();
  const openChat = (id: string | null) => { navigate(id); onNavigate?.(); };
  const showCenter = useUi((s) => s.showCenter);
  const { pinned, rest, groups } = searching
    ? sideChats(results.filter((chat) => !chat.archived), results.length) : sideChats(list);
  const archiveRows = searching ? results.filter((chat) => chat.archived) : archived;
  const { sel, overlays } = useChatSelection({ chats: [...pinned, ...rest], onOpen: openChat, resetKey: text });
  // The open chat's row runs into its window (decision 24 «Chats»): one tab for the whole list.
  // With All chats / All materials (or an expanded document) in the centre no row is open.
  const openKey = useOpenChatKey();
  // AnimatedList (stage 6): the rows enter once, on the first load; a chat that arrives later fades in alone.
  useListEntrance('chats', sel.listRef, load === 'ready' || load === 'error' || list.length > 0, list.map((c) => c.id));

  const row = (c: KbChatSummary) => {
    const current = openKey === c.id;
    const selection = sel.rowProps(c.id);
    return (
      <li key={c.id} {...selection} data-entrance={c.id}
        onClickCapture={(event) => { if (isNode(event.target) && event.currentTarget.contains(event.target)) { selection.onClickCapture(event); } }}>
        <div role="gridcell" className="kb-chatlist-row">
          <button type="button" className={`kb-row kb-row--tabbed kb-chatrow${current ? ' is-current' : ''}${c.unread ? ' is-unread' : ''}`}
            data-tab-key={c.id} aria-current={current ? 'page' : undefined} onClick={() => openChat(c.id)}>
            <SelectionCheckbox checked={sel.selected.has(c.id)} />
            <ChatRowIcon chat={c} />
            <span className="kb-row__text">{c.title}</span>
            <ChatMark chat={c} current={current} />
          </button>
        </div>
      </li>
    );
  };

  return (
    <>
    <div className="kb-searchfield kb-chatfilter">
      <Icon name="search" size={15} />
      <input type="search" aria-label="Search chats" placeholder="Search chats" value={search}
        onChange={(event) => changeSearch(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && search) { event.preventDefault(); event.stopPropagation(); changeSearch(''); }
          if (event.key === 'Enter' && results[0] && searching) {
            event.preventDefault();
            openChat((pinned[0] ?? rest[0] ?? results[0]).id);
          }
        }} />
    </div>
    <div className="kb-side__scroll kb-tabhost kb-chatdirectory" {...sel.listProps}>
      <ActiveTab host={sel.listRef} activeKey={openKey} variant="bridge" />
      {searching && page.error && <Banner tone="error" title="Chats couldn’t be searched."
        actions={<Button size="sm" onClick={page.reload}>Try again</Button>}>{page.error}</Banner>}
      {pending && <p role="status" className="kb-side__note">Searching…</p>}
      {searching && !pending && page.loaded && !results.length && <p role="status" className="kb-side__note">No chats match.</p>}
      {!searching && load === 'loading' && list.length === 0 && <div className="kb-side__wait"><Spinner label="Loading chats" size="sm" /></div>}
      {!searching && load === 'error' && list.length === 0 && (
        <div className="kb-side__pad">
          <Banner tone="error" title="Chats couldn’t be loaded."
            actions={<Button size="sm" icon="retry" onClick={() => void chats.getState().loadList()}>Try again</Button>}>
            {error}
          </Banner>
        </div>
      )}
      {!searching && load === 'ready' && list.length === 0 && archived.length === 0 && (
        <EmptyState icon="chats" title="No chats yet" compact art={<HalftoneArt id="chats" compact />}>Ask your first question in the field below.</EmptyState>
      )}
      {pinned.length > 0 && (
        <section aria-label="Pinned">
          <h3 className="kb-subhead" data-entrance=""><span className="kb-subhead__text">Pinned</span></h3>
          <ul className="kb-list" {...sel.gridProps} aria-label="Pinned">{pinned.map(row)}</ul>
        </section>
      )}
      {groups.map((g) => (
        <section key={g.label} aria-label={g.label}>
          <h3 className="kb-subhead" data-entrance=""><span className="kb-subhead__text">{g.label}</span></h3>
          <ul className="kb-list" {...sel.gridProps} aria-label={g.label}>{g.items.map(row)}</ul>
        </section>
      ))}
      {archiveRows.length > 0 && (
        <section aria-label="Archived">
          <h3 className="kb-subhead"><span className="kb-subhead__text">Archived</span></h3>
          {archiveRows.map((c) => (
            <button key={c.id} type="button" className="kb-row kb-chatrow kb-chatrow--archived"
              aria-current={openKey === c.id ? 'page' : undefined} onClick={() => openChat(c.id)}>
              <ChatRowIcon chat={c} />
              <span className="kb-row__text">{c.title}</span><small>archived</small>
            </button>
          ))}
        </section>
      )}
      {searching && !pending && <PageControls label="Chat results" page={page} />}
      {(list.length > 0 || archived.length > 0 || archiveError) && (
        <button type="button" className={`kb-row kb-row--more${center === 'allChats' ? ' is-current' : ''}`} data-entrance=""
          onClick={() => showCenter('allChats')} aria-current={center === 'allChats' ? 'page' : undefined}>
          <span className="kb-row__text">All chats · {total}</span>
        </button>
      )}
      {overlays}
    </div>
    </>
  );
}

type Filter = 'all' | 'pinned' | 'recording' | 'archived';

/** "All chats" over the whole centre (v16): search, filter, folder, groups by date, ⋯ per row. */
export function AllChats() {
  const { client, bridge } = useServices();
  const openChat = useOpenChat();
  const showCenter = useUi((s) => s.showCenter);
  const [newPlay, replayNew] = useIconPlay();
  const total = useChats((s) => s.listTotal);
  const listVersion = useChats((s) => s.list);
  const root = useLibrary((s) => s.library?.root);
  const folders = useLibrary((s) => s.folders);
  const tone = useFolderTone();
  const [q, setQ] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const [folder, setFolder] = useState('');
  const [query, setQuery] = useState('');
  const [notice, setNotice] = useState<string | null>(null);
  const searchId = useId();
  const folderId = useId();

  useEffect(() => {
    const t = window.setTimeout(() => setQuery(q.trim()), q ? 150 : 0);
    return () => window.clearTimeout(t);
  }, [q]);
  const page = useCursorPage(JSON.stringify([root, query, filter, folder]), listVersion, query === q.trim(),
    (cursor, limit) => chatDirectory(client, bridge.bbChat, { query, filter, folder, cursor, limit }),
    (c) => ({ after_key: c.updated_at, after_id: c.id }));
  const pending = query !== q.trim();
  const groups = groupBy(pending ? [] : page.rows, (c) => dayBucket(c.updated_at));
  // 0.3.1 F4: the same selection as the side panel, with labelled actions (there is room here).
  const { sel, overlays } = useChatSelection({
    chats: groups.flatMap((g) => g.items), onOpen: (id) => openChat(id), variant: 'full', resetKey: `${q}\n${filter}\n${folder}\n${page.number}`,
  });
  const folderName = (id: string) => folders.find((f) => f.id === id)?.name;

  return (
    <SelectionHeaderProvider>
    <section className="kb-center kb-allchats" data-selection-surface="" data-pane="center" aria-label="All chats">
      <SelectionHeader className="kb-head" heading={<h1 className="kb-head__title">All chats <span className="kb-head__count">{total}</span></h1>}>
        <span className="kb-head__spacer" />
        <Button size="sm" variant="fill" icon="newChat" iconPlay={newPlay}
          onClick={() => { replayNew(); openChat(null); }}>New chat</Button>
        <IconButton icon="close" label="Back to the chat" onClick={() => showCenter('chat')} />
      </SelectionHeader>
      <div className="kb-allchats__tools">
        <div className="kb-searchfield">
          <Icon name="search" size={14} />
          <label htmlFor={searchId} className="kb-visually-hidden">Find in chats</label>
          <input id={searchId} type="search" placeholder="Find in chats…" value={q} onChange={(e) => setQ(e.target.value)} autoFocus />
        </div>
        <Segmented<Filter> label="Show" size="sm" value={filter} onChange={setFilter}
          options={[{ value: 'all', label: 'All' }, { value: 'pinned', label: 'Pinned' }, { value: 'recording', label: 'During recording' },
            { value: 'archived', label: 'Archived' }]} />
        <span className="kb-head__spacer" />
        {/* Label and select wrap together, never apart (QA D16). */}
        <span className="kb-allchats__folder" data-testid="allchats-folder">
          <label htmlFor={folderId} className="kb-allchats__folder-label">Folder</label>
          <span className="kb-select">
            <FolderSelect id={folderId} value={folder} onValue={setFolder} userOnly initialLabel="All" />
            <Icon name="chevronDown" size={12} className="kb-select__chev" />
          </span>
        </span>
      </div>
      {notice && <p className="kb-notice" role="status">{notice}</p>}
      <div className="kb-allchats__body" {...sel.listProps}>
        {page.error && <Banner tone="error" title="Chats couldn’t be loaded." actions={<Button size="sm" onClick={page.reload}>Try again</Button>}>{page.error}</Banner>}
        {(pending || (page.loading && !page.loaded)) && <div className="kb-chat__wait"><Spinner label="Loading chats" /></div>}
        {!pending && page.loaded && !page.rows.length && <EmptyState icon="chats" title={q ? `No chats match “${q.trim()}”` : 'No chats here'} compact />}
        {groups.map((g) => (
          <section key={g.label} aria-label={g.label} className="kb-allchats__group">
            <h2 className="kb-subhead"><span className="kb-subhead__text">{g.label}</span></h2>
            <ul className="kb-allchats__list" {...sel.gridProps} aria-label={g.label}>
              {g.items.map((c) => (
                <li key={c.id} className="kb-allchats__row" {...sel.rowProps(c.id)}>
                  <SelectionCheckbox checked={sel.selected.has(c.id)} />
                  <button type="button" className="kb-allchats__main" onClick={() => openChat(c.id)}>
                    <span className="kb-allchats__title">{c.pinned && <Icon name="pin" size={13} />}{c.title}</span>
                    <span className="kb-allchats__preview">{c.last_preview}</span>
                  </button>
                  <span className="kb-allchats__tags">
                    {c.archived && <small>Archived</small>}
                    {isWaitingForUser(c) && <WaitingMark />}
                    {c.recording_material_id && <span className="kb-tag kb-tag--static"><Icon name="mic" size={12} />recording</span>}
                    {c.folder_ids.slice(0, 2).map((id) => folderName(id) && (
                      <span key={id} className="kb-tag kb-tag--static"><i className={`kb-fdot kb-fdot--${tone(id)}`} aria-hidden="true" />{folderName(id)}</span>
                    ))}
                  </span>
                  <span className="kb-allchats__time">{clockOrDate(c.updated_at)}</span>
                  <span data-sel-ignore>{!sel.selecting && <ChatMenu chat={c} size="sm" onNotice={setNotice} />}</span>
                </li>
              ))}
            </ul>
          </section>
        ))}
        {!pending && <PageControls label="Chats" page={page} />}
        {overlays}
      </div>
    </section>
    </SelectionHeaderProvider>
  );
}
