import { PaperIcon } from '../paper/Icon';
import { useId, useRef, useState } from 'react';
import type { KbChatSummary } from '../../api/kb/types.gen';
import { Button, IconButton, Menu, Modal } from '../ui';
import { Popover } from '../ui/Popover';
import { useServices, useUi } from '../state/context';
import { useOpenDocument } from '../state/document';
import { ExportChat } from './ExportChat';
import { ToolGrants, toolPermissionsTitle } from './ToolGrants';
import { savedText } from './saved';

export const DELETE_CHAT_NOTICE = 'The chat and its answers will be removed. Materials, wiki pages and decks created from it stay in your library.';

/**
 * Chat ⋯ menu (v3): pin, rename, export, save to wiki as an analysis, delete. Every action
 * reports its real outcome through `onNotice` (a status line), never silently.
 */
export function ChatMenu({ chat, onNotice, onRename, onCloseTab, onFind, canManageTools, dock = false, size = 'md' }: {
  chat: KbChatSummary;
  onNotice: (text: string, ms?: number) => void;
  /** Inline rename (chat header); without it a small rename field opens here. */
  onRename?: () => void;
  onCloseTab?: () => void;
  dock?: boolean;
  onFind?: () => void;
  canManageTools?: boolean;
  size?: 'sm' | 'md';
}) {
  const { chats, bridge, ui } = useServices();
  const open = useOpenDocument();
  const right = useUi((s) => s.right);
  const overview = right?.kind === 'overview' && right.chatId === chat.id;
  const anchor = useRef<HTMLButtonElement | null>(null);
  const [menu, setMenu] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [permissionsFor, setPermissionsFor] = useState<string | null>(null);
  const tools = canManageTools && !chat.archived && bridge.bbCapability;
  const [confirm, setConfirm] = useState(false);
  const [keepExperience, setKeepExperience] = useState(true);
  const [busy, setBusy] = useState(false);
  const native = Boolean(bridge.bbChat);
  const toggleArchive = async () => {
    setBusy(true);
    const result = await chats.getState().setArchived(chat.id, !chat.archived);
    setBusy(false);
    onNotice(result.ok ? (chat.archived ? 'Chat restored.' : 'Chat archived.') : result.error);
  };

  const saveToWiki = async () => {
    const res = await chats.getState().saveChat(chat.id);
    if (!res.ok) { onNotice(`Couldn’t save to the wiki: ${res.error}`); return; }
    onNotice(savedText(res.value), res.value.warning ? 10_000 : undefined);
    open({ type: 'page', id: res.value.id });
  };

  return (
    <>
      {dock ? <div className="ch-dock"><div className="arch"><PaperIcon name="archive" />
        <span className="t"><b>This chat is archived</b><small>It stays in search. Restore it to keep asking.</small></span>
        {!native && <Button size="sm" onClick={() => { setKeepExperience(true); setConfirm(true); }}>Delete</Button>}
        <Button size="sm" variant="fill" busy={busy} onClick={() => void toggleArchive()}>Restore</Button>
      </div></div> : <>
      {onRename && size === 'md' && <button type="button" className="ib" title="Export" aria-label="Export" onClick={() => setExporting(true)}><PaperIcon name="share" /></button>}
      <IconButton ref={anchor} icon="more" label={`More for “${chat.title}”`} size={size} aria-haspopup="menu" aria-expanded={menu}
        onClick={() => setMenu((v) => !v)} />
      <Menu open={menu} onClose={() => setMenu(false)} anchorRef={anchor} label="Chat actions" items={[
        {
          id: 'pin', label: chat.pinned ? 'Unpin' : 'Pin', icon: chat.pinned ? 'unpin' : 'pin',
          onSelect: () => {
            void chats.getState().setPinned(chat.id, !chat.pinned).then((r) => { if (!r.ok) { onNotice(r.error); } });
          },
        },
        ...(onRename ? [{ id: 'overview', label: overview ? 'Close the chat overview' : 'Chat overview', icon: 'panelRight' as const,
          onSelect: () => overview ? ui.getState().closeDoc() : ui.getState().openOverview(chat.id) }] : []),
        { id: 'rename', label: 'Rename', icon: 'pencil', onSelect: () => (onRename ? onRename() : setRenaming(true)) },
        ...(onFind ? [{ id: 'find', label: 'Find in chat', icon: 'search' as const, onSelect: onFind }] : []),
        ...(tools ? [{ id: 'tool-grants', label: toolPermissionsTitle(), icon: 'permission' as const,
          onSelect: () => setPermissionsFor(chat.id) }] : []),
        { id: 'export', label: 'Export', icon: 'export', onSelect: () => setExporting(true) },
        { id: 'save', label: 'Save to wiki as analysis', icon: 'saveWiki', onSelect: () => void saveToWiki() },
        ...(onCloseTab ? [{ id: 'close-tab', label: 'Close tab', icon: 'close' as const, onSelect: onCloseTab }] : []),
        { id: 'archive', label: chat.archived ? 'Restore chat' : 'Archive chat', disabled: busy || chat.state === 'answering',
          onSelect: () => void toggleArchive() },
        ...(!native ? [{ id: 'delete', label: 'Delete', icon: 'trash' as const, danger: true,
          onSelect: () => { setKeepExperience(true); setConfirm(true); } }] : []),
      ]} />
      </>}
      {!onRename && (
        <Popover open={renaming} onClose={() => setRenaming(false)} anchorRef={anchor} label="Rename chat" placement="bottom-end" width={280}>
          <RenameForm title={chat.title} onCancel={() => setRenaming(false)} onSave={async (title) => {
            const r = await chats.getState().rename(chat.id, title);
            if (!r.ok) { return r.error; }
            setRenaming(false);
            return null;
          }} />
        </Popover>
      )}
      {exporting && <ExportChat chatId={chat.id} onClose={() => setExporting(false)} onNotice={onNotice} />}
      {tools && permissionsFor === chat.id &&
        <ToolGrants key={chat.id} chatId={chat.id} call={tools} onClose={() => setPermissionsFor(null)} />}
      <Modal open={confirm} onClose={() => { if (!busy) { setConfirm(false); } }}
        title={'Delete «' + chat.title + '» permanently?'} className="kb-confirm" testId="confirm-delete-chat">
        <div className="kb-confirm__body">
          <p>{DELETE_CHAT_NOTICE}</p>
          <label><input type="checkbox" checked={keepExperience}
            onChange={(e) => setKeepExperience(e.currentTarget.checked)} /> Keep anonymous learning counts in Me</label>
          <p>Clear this to also remove this chat’s contribution to patterns.</p>
        </div>
        <footer className="kb-confirm__foot">
          <Button variant="quiet" disabled={busy} onClick={() => setConfirm(false)}>Cancel</Button>
          <Button variant="danger" disabled={busy} busy={busy} onClick={() => {
            setBusy(true);
            void chats.getState().remove(chat.id, keepExperience).then((r) => {
              setBusy(false);
              setConfirm(false);
              onNotice(r.ok ? 'Chat deleted.' : r.error);
            });
          }}>Delete permanently</Button>
        </footer>
      </Modal>
    </>
  );
}

export function RenameForm({ title, onSave, onCancel, label = 'Chat name' }: {
  title: string; onSave: (title: string) => Promise<string | null>; onCancel: () => void; label?: string;
}) {
  const [value, setValue] = useState(title);
  const [error, setError] = useState<string | null>(null);
  const id = useId();
  /** Esc already decided; the blur that follows must not save. */
  const settled = useRef(false);
  const commit = async (fromBlur: boolean) => {
    if (settled.current) { return; }
    const next = value.trim();
    // Leaving the field (QA D7) saves a real change and drops an empty or unchanged one.
    if (!next) { if (fromBlur) { settled.current = true; onCancel(); } else { setError('Enter a name.'); } return; }
    if (next === title) { settled.current = true; onCancel(); return; }
    settled.current = true;
    const problem = await onSave(next);
    settled.current = problem === null;
    setError(problem);
  };
  return (
    <form className="kb-rename" onSubmit={(e) => { e.preventDefault(); void commit(false); }}>
      <label htmlFor={id} className="kb-visually-hidden">{label}</label>
      <input id={id} className="kb-rename__input" value={value} autoFocus onChange={(e) => { setValue(e.target.value); setError(null); }}
        onKeyDown={(e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); settled.current = true; onCancel(); } }}
        onBlur={() => void commit(true)}
        aria-invalid={error ? true : undefined} />
      {error && <p className="kb-inline-error kb-inline-error--flat" role="alert">{error}</p>}
    </form>
  );
}
