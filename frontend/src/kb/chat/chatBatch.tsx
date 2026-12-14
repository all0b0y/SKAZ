import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import type { KbChatSummary } from '../../api/kb/types.gen';
import { useServices } from '../state/context';
import { useExportItems } from '../document/exportItems';
import { BatchDeleteDialog, SelectionBar, ShortcutsPopover, countOf, namesList, resultText, useListSelection } from '../ui/listSelection';
import type { BatchResult, ListSelection, SelectionAction, SelectionSet } from '../ui/listSelection';

/** One chat action as a batch step: ActionResult → throw, so `runOneByOne`-style results keep the reason. */
async function each(ids: ReadonlyArray<string>, fn: (id: string) => Promise<{ ok: true } | { ok: false; error: string }>): Promise<BatchResult> {
  const out: BatchResult = { done: [], skipped: [] };
  for (const id of ids) {
    const r = await fn(id);
    if (r.ok) { out.done.push(id); } else { out.skipped.push({ id, reason: r.error }); }
  }
  return out;
}

/**
 * Chats in the side panel, several at once (0.3.1 F4, mockup lib-v2 «Chats»): Pin, Export .md,
 * Delete; ⋯ Unpin, Mark as read, Save to wiki as analyses. Selecting never opens a chat.
 */
interface ChatSelection { sel: ListSelection; overlays: ReactNode }

export function useChatSelection({ chats: list, onOpen, variant = 'compact', resetKey }: {
  chats: ReadonlyArray<KbChatSummary>;
  onOpen: (id: string) => void;
  /** The side panel is narrow (icons); "All chats" over the centre has room for labels. */
  variant?: 'full' | 'compact';
  /** Another search, filter or folder: the selection starts over. */
  resetKey?: unknown;
}): ChatSelection {
  const { chats, ui, bridge } = useServices();
  const archives = Boolean(bridge.bbChat);
  const exp = useExportItems();
  const exportItems = exp.run;
  const exportMd = exportItems ? (picked: Array<KbChatSummary>) => { exportItems(picked.map((c) => ({ type: 'chat' as const, id: c.id }))); } : null;
  const [deleteIds, setDeleteIds] = useState<Array<string> | null>(null);
  const [keepExperience, setKeepExperience] = useState(true);
  const confirmDelete = (ids: Array<string>) => {
    setKeepExperience(true);
    setDeleteIds(ids);
  };
  const byId = new Map(list.map((c) => [c.id, c]));
  const pick = (ids: ReadonlyArray<string>) => ids.flatMap((id) => {
    const chat = byId.get(id);
    return chat ? [chat] : [];
  });
  const sel = useListSelection({
    ids: list.map((c) => c.id),
    onOpen,
    onDelete: confirmDelete,
    onExport: exportMd ? (ids) => exportMd(pick(ids)) : undefined,
    resetKey,
  });
  const toast = (text: string, res: BatchResult, undo?: () => void) => ui.getState().showToast({
    text, tone: res.skipped.length ? 'problem' : 'done', action: undo && res.done.length ? { label: 'Undo', run: undo } : undefined,
  });

  const setPinned = async (ids: Array<string>, pinned: boolean, withUndo = true) => {
    // A search result may be older than the sidebar cache. Undo must use the
    // current pinned flag where available and still reach those older chats.
    const current = new Map(chats.getState().list.map((c) => [c.id, c]));
    const todo = ids.filter((id) => (current.get(id) ?? (withUndo ? byId.get(id) : undefined))?.pinned !== pinned);
    sel.clear();
    if (!todo.length) { ui.getState().showToast({ text: pinned ? 'Already pinned' : 'None of them is pinned' }); return; }
    const res = await each(todo, (id) => chats.getState().setPinned(id, pinned));
    if (todo.some((id) => !current.has(id))) { await chats.getState().loadList(); }
    const verb = pinned ? 'Pinned' : 'Unpinned';
    toast(res.skipped.length ? resultText(verb, res, 'chat') : `${verb} ${countOf(res.done.length, 'chat')}`, res,
      withUndo ? () => void setPinned(res.done, !pinned, false) : undefined);
  };
  const markRead = async (ids: Array<string>) => {
    const todo = pick(ids).filter((c) => c.unread).map((c) => c.id);
    sel.clear();
    for (const id of todo) { await chats.getState().markRead(id); }
    ui.getState().showToast({ text: todo.length ? `Marked ${countOf(todo.length, 'chat')} as read` : 'Nothing new to mark' });
  };
  const save = async (ids: Array<string>) => {
    sel.clear();
    let partial = 0;
    const res = await each(ids, async (id) => {
      const r = await chats.getState().saveChat(id);
      if (r.ok && r.value.warning) { partial += 1; }
      return r.ok ? { ok: true as const } : r;
    });
    // Decision 9: diagrams without material quotes are left out — the toast says in how many chats.
    const leftOut = partial ? ` ${partial} saved without diagrams: they have no quotes from your materials.` : '';
    toast(res.skipped.length ? `${resultText('Saved', res, 'chat')}${leftOut}`
      : `Saved ${countOf(res.done.length, 'chat')} to the wiki as analyses${leftOut ? `.${leftOut}` : ''}`, res);
  };

  const ids = () => sel.ordered;
  const actions: Array<SelectionAction> = [
    { id: 'pin', label: 'Pin', icon: 'pin', onSelect: () => void setPinned(ids(), true) },
    {
      id: 'export', label: 'Export .md', icon: 'export', shortcut: '⌘⇧E', disabled: !exportMd,
      onSelect: () => exportMd?.(pick(ids())),
    },
    { id: 'delete', label: archives ? 'Archive' : 'Delete', icon: 'trash', shortcut: '⌘⌫', danger: true, onSelect: () => confirmDelete(ids()) },
  ];
  const more: Array<SelectionAction> = [
    { id: 'unpin', label: 'Unpin', icon: 'unpin', onSelect: () => void setPinned(ids(), false) },
    { id: 'read', label: 'Mark as read', icon: 'check', onSelect: () => void markRead(ids()) },
    { id: 'save', label: 'Save to wiki as analyses', icon: 'saveWiki', onSelect: () => void save(ids()) },
  ];

  const [clock, setClock] = useState(Date.now);
  useEffect(() => {
    const refresh = () => setClock(Date.now());
    window.addEventListener('focus', refresh);
    const timer = window.setInterval(refresh, 60_000);
    return () => { window.removeEventListener('focus', refresh); window.clearInterval(timer); };
  }, []);
  const cutoff = clock - 30 * 86_400_000;
  const sets: Array<SelectionSet> = [
    { id: 'all', label: 'All', ids: list.map((c) => c.id) },
    { id: 'unread', label: 'Unread', ids: list.filter((c) => c.unread).map((c) => c.id) },
    { id: 'pinned', label: 'Pinned', ids: list.filter((c) => c.pinned).map((c) => c.id) },
    { id: 'old', label: 'Older than 30 days',
      ids: list.filter((c) => Date.parse(c.updated_at) < cutoff).map((c) => c.id) },
  ];
  const doomed = pick(deleteIds ?? []);
  const answering = doomed.filter((c) => c.state === 'answering');
  const overlays = (
    <>
      <SelectionBar selection={sel} sets={sets} hintKey="list-selection" count={sel.selected.size} variant={variant} actions={actions} more={more} onClear={sel.clear} />
      {exp.dialog}
      <ShortcutsPopover open={sel.shortcutsOpen} onClose={() => sel.setShortcutsOpen(false)} anchorRef={sel.listRef}
        has={{ delete: true, export: Boolean(exportMd) }} />
      <BatchDeleteDialog open={deleteIds !== null} onClose={() => setDeleteIds(null)} count={doomed.length} testId="delete-chats"
        verb={archives ? 'Archive' : 'Delete'} title={`${archives ? 'Archive' : 'Delete'} ${countOf(doomed.length, 'chat')}?`}
        preview={async () => (
          <ul className="kb-delprev__list">
            <li>{namesList(doomed.map((c) => c.title))} and {doomed.length === 1 ? 'its messages' : 'their messages'}</li>
            <li>{archives ? 'Restore archived chats from All chats.' : 'Wiki pages saved from them stay'}</li>
            <li>{answering.length
              ? <>{namesList(answering.map((c) => c.title))} {answering.length === 1 ? 'is' : 'are'} still answering — skipped</>
              : 'A chat that is still answering is skipped — it says so'}</li>
          </ul>
        )}
        options={!archives && <label><input type="checkbox" checked={keepExperience}
          onChange={(event) => setKeepExperience(event.currentTarget.checked)} /> Keep anonymous learning counts in Me</label>}
        onDelete={async () => {
          const res: BatchResult = { done: [], skipped: [] };
          for (const c of doomed) {
            if (c.state === 'answering') { res.skipped.push({ id: c.id, reason: `“${c.title}” is still answering` }); continue; }
            const r = await chats.getState().remove(c.id, keepExperience);
            if (r.ok) { res.done.push(c.id); } else { res.skipped.push({ id: c.id, reason: r.error }); }
          }
          setDeleteIds(null);
          sel.clear();
          toast(resultText(archives ? 'Archived' : 'Deleted', res, 'chat'), res);
        }} />
    </>
  );
  return { sel, overlays };
}
