import { useFolderDirectory } from '../library/folderDirectory';
import { PageControls } from '../ui/cursorPage';
import { useEffect, useRef, useState } from 'react';
import type { DragEvent, ReactNode, RefObject } from 'react';
import { useMakeStudy } from '../study/makeFrom';
import type { KbDeletePreview, KbFolder, KbMaterialSummary } from '../../api/kb/types.gen';
import { Icon, Popover } from '../ui';
import { PageChip } from '../document/parts';
import { plural } from '../document/text';
import { NameField } from '../library/NameField';
import { useLibrary, useServices } from '../state/context';
import { BatchDeleteDialog, ContextMenu, SelectionBar, ShortcutsPopover, countOf, endItemsDrag, namesList, resultText, runOneByOne, startItemsDrag, useListSelection } from '../ui/listSelection';
import type { BatchResult, ListSelection, SelectionAction, SelectionSet } from '../ui/listSelection';
import type { MenuItem } from '../ui/Popover';
import { useExportItems } from '../document/exportItems';
import { KIND_LABEL } from '../library/materialMeta';

/**
 * Batch actions on materials (0.3.1 F2/F3/F4), shared by the All materials table and the side
 * panel: over the existing routes one by one (contract «Пакетные действия»).
 */

/** Rows that can't be selected or dragged, with the reason shown on them (contract F4). */
export function materialReason(m: Pick<KbMaterialSummary, 'status' | 'wiki_state'>): string | null {
  if (m.status === 'recording') { return 'Being recorded — can’t be selected yet'; }
  if (m.wiki_state === 'processing') { return 'Being added to the wiki — wait until it’s done'; }
  return null;
}

/** Why a dragged material can't go into a folder, or null. */
export function dragBlockReason(m: Pick<KbMaterialSummary, 'status' | 'wiki_state'>): string | null {
  if (m.status === 'recording') { return 'Being recorded — can’t be moved yet'; }
  if (m.wiki_state === 'processing') { return 'Being added to the wiki — can’t be moved yet'; }
  return null;
}

/** Ready and not in the wiki yet (or the last try failed): "Add to wiki · N" counts these (images have no extracted text). */
export const canAddToWiki = (m: KbMaterialSummary) =>
  m.kind !== 'image' && m.status === 'ready' && (m.wiki_state === 'not_in_wiki' || m.wiki_state === 'failed');

export interface MovedMaterial { id: string; from: string }

function missingSourceFolder(id: string): never {
  throw new Error(`No source folder for material ${id}`);
}

export function useMaterialBatch() {
  const { client, library, ui, composer } = useServices();
  const nameOf = (folderId: string) => library.getState().folders.find((f) => f.id === folderId)?.name ?? 'the folder';

  const undo = async (moved: Array<MovedMaterial>) => {
    const from = new Map(moved.map((m) => [m.id, m.from]));
    const res = await runOneByOne(moved.map((m) => m.id), (id) => client.call('PATCH /kb/materials/{material_id}', {
      path: { material_id: id }, body: { folder_id: from.get(id) ?? missingSourceFolder(id) },
    }));
    await library.getState().loadContent();
    ui.getState().showToast(res.skipped.length
      ? { text: resultText('Moved back', res, 'material'), tone: 'problem' }
      : { text: `Moved ${countOf(res.done.length, 'material')} back` });
  };

  /** Move to a folder, one PATCH each; the toast says what moved and offers Undo (back to the old folders). */
  const move = async (list: ReadonlyArray<Pick<KbMaterialSummary, 'id' | 'folder_id'>>, folderId: string) => {
    const name = nameOf(folderId);
    const todo = list.filter((m) => m.folder_id !== folderId);
    if (!todo.length) {
      ui.getState().showToast({ text: `Already in «${name}»` });
      return { done: [], skipped: [] };
    }
    const from = new Map(todo.map((m) => [m.id, m.folder_id]));
    const res = await runOneByOne(todo.map((m) => m.id), (id) => client.call('PATCH /kb/materials/{material_id}', {
      path: { material_id: id }, body: { folder_id: folderId },
    }));
    await library.getState().loadContent();
    const moved = res.done.map((id) => ({ id, from: from.get(id) ?? missingSourceFolder(id) }));
    ui.getState().showToast({
      text: res.skipped.length ? resultText('Moved', res, 'material') : `Moved ${countOf(moved.length, 'material')} to «${name}»`,
      tone: res.skipped.length ? 'problem' : 'done',
      action: moved.length ? { label: 'Undo', run: () => void undo(moved) } : undefined,
    });
    return res;
  };

  /** "Ask in chat" / ⌘↩: the materials become @-mentions in the current chat's field. */
  const ask = (list: ReadonlyArray<Pick<KbMaterialSummary, 'id' | 'title'>>) => {
    if (!list.length) { return; }
    const s = ui.getState();
    if (s.center !== 'chat') { s.showCenter('chat'); }
    if (s.docExpanded) { s.toggleDocExpanded(); }
    composer.getState().push(list.map((m) => ({ kind: 'mention' as const, ref: { type: 'material' as const, id: m.id, title: m.title } })), { focus: true });
  };

  const addToWiki = async (list: ReadonlyArray<KbMaterialSummary>) => {
    const todo = list.filter(canAddToWiki);
    if (!todo.length) { return; }
    const res = await runOneByOne(todo.map((m) => m.id), (id) => client.call('POST /kb/materials/{material_id}/ingest', { path: { material_id: id } }));
    await library.getState().loadContent();
    ui.getState().showToast(res.skipped.length
      ? { text: resultText('Started adding', res, 'material'), tone: 'problem' }
      : { text: `Adding ${countOf(res.done.length, 'material')} to the wiki` });
  };

  return { move, ask, addToWiki, undo };
}

const uniq = <T extends { id: string }>(xs: Array<T>) => [...new Map(xs.map((x) => [x.id, x])).values()];

/** Preview of deleting several materials: the per-material previews, summed. */
export async function materialsDeletePreview(client: ReturnType<typeof useServices>['client'], list: ReadonlyArray<KbMaterialSummary>) {
  const previews: Array<KbDeletePreview> = [];
  for (const m of list) { previews.push(await client.call('GET /kb/materials/{material_id}/delete-preview', { path: { material_id: m.id } })); }
  const claims = previews.reduce((n, p) => n + p.claims_removed, 0);
  const removed = uniq(previews.flatMap((p) => p.pages_removed));
  const changed = uniq(previews.flatMap((p) => p.pages_changed)).filter((p) => !removed.some((r) => r.id === p.id));
  return (
    <div className="kb-delprev">
      <ul className="kb-delprev__list">
        <li>{namesList(list.map((m) => m.title))} and {list.length === 1 ? 'its file' : 'their files'}</li>
        <li>{claims === 0 && !removed.length && !changed.length ? 'None of them is a source in the wiki — no page loses a source.'
          : claims === 0 ? 'No statements in the wiki come from these materials alone.'
            : <><b>{plural(claims, 'statement')}</b> from these materials {claims === 1 ? 'leaves' : 'leave'} the wiki.</>}</li>
        <li>Your notes are never touched.</li>
      </ul>
      {removed.length > 0 && (
        <div className="kb-delprev__group">
          <p className="kb-delprev__head">Pages removed</p>
          <div className="kb-chips">{removed.map((p) => <PageChip key={p.id} page={p} />)}</div>
        </div>
      )}
      {changed.length > 0 && (
        <div className="kb-delprev__group">
          <p className="kb-delprev__head">Pages changed</p>
          <div className="kb-chips">{changed.map((p) => <PageChip key={p.id} page={p} />)}</div>
        </div>
      )}
    </div>
  );
}

/** "Delete N materials?" — one window built from the delete previews, then DELETE one by one. */
export function DeleteMaterialsDialog({ list, open, onClose, onDone }: {
  list: ReadonlyArray<KbMaterialSummary>; open: boolean; onClose: () => void; onDone: (result: BatchResult) => void;
}) {
  const { client, library, ui } = useServices();
  return (
    <BatchDeleteDialog open={open} onClose={onClose} count={list.length} testId="delete-materials"
      title={`Delete ${countOf(list.length, 'material')}?`}
      preview={() => materialsDeletePreview(client, list)}
      onDelete={async () => {
        const res = await runOneByOne(list.map((m) => m.id), (id) => client.call('DELETE /kb/materials/{material_id}', { path: { material_id: id } }));
        onClose();
        for (const id of res.done) { void library.getState().forgetMaterial(id); }
        const opened = ui.getState().docMaterialId;
        if (opened && res.done.includes(opened)) { ui.getState().closeDoc(); }
        ui.getState().showToast({ text: resultText('Deleted', res, 'material'), tone: res.skipped.length ? 'problem' : 'done' });
        onDone(res);
      }} />
  );
}

/**
 * "Move to…" (mockup lib-v1): "Move N materials to", the folders with their counts, "New folder…".
 * A typed new folder is made and the materials go into it in one step (as F1).
 */
export function MoveToMenu({ open, onClose, anchorRef, count, onPick }: {
  open: boolean;
  onClose: () => void;
  anchorRef: RefObject<HTMLElement | null>;
  count: number;
  onPick: (folderId: string) => void;
}) {
  const directory = useFolderDirectory(open);
  const folders = directory.rows;
  const { library } = useServices();
  const [creating, setCreating] = useState(false);
  const close = () => { setCreating(false); onClose(); };
  return (
    <Popover open={open} onClose={close} anchorRef={anchorRef} label="Move to" placement="top-start" width={260} className="kb-moveto"
      onKeyDown={(e) => {
        // ↑↓ through the folders, as in every menu.
        if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') { return; }
        const all = Array.from(e.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]'));
        if (!all.length) { return; }
        e.preventDefault();
        const candidates: ReadonlyArray<Element | null> = all;
        const i = candidates.indexOf(document.activeElement);
        all[(i + (e.key === 'ArrowDown' ? 1 : -1) + all.length) % all.length]?.focus();
      }}>
      <p className="kb-moveto__head">Move {countOf(count, 'material')} to</p>
      <div role="menu" aria-label="Folders" className="kb-menu__list">
        {folders.map((f: KbFolder) => (
          <button key={f.id} type="button" role="menuitem" className="kb-menu__item" onClick={() => { close(); onPick(f.id); }}>
            <Icon name={f.system ? 'inbox' : 'folder'} size={14} />
            <span className="kb-menu__label">{f.name}</span>
            <span className="kb-menu__note">{f.material_count}</span>
          </button>
        ))}
        {!creating && (
          <button type="button" role="menuitem" className="kb-menu__item" onClick={() => setCreating(true)}>
            <Icon name="folderPlus" size={14} />
            <span className="kb-menu__label">New folder…</span>
          </button>
        )}
      </div>
      <PageControls label="Move folders" page={directory} />
      {creating && (
        <NameField label="New folder name" placeholder="Folder name"
          onSubmit={async (name) => {
            const r = await library.getState().createFolder(name);
            if (r.ok) { onPick(r.value.id); }
            return r;
          }}
          onDone={close} />
      )}
    </Popover>
  );
}

/** A ref whose element is chosen when a popup opens (the bar button, else the list). */
export function useAnchor(): [RefObject<HTMLElement | null>, (el: HTMLElement | null) => void] {
  const ref = useRef<HTMLElement | null>(null);
  return [ref, (el) => { ref.current = el; }];
}

/** The actions of a material selection, for the bar, ⋯ and the right-click menu. */
export function materialActions(list: ReadonlyArray<KbMaterialSummary>, run: {
  move: () => void; ask: () => void; addToWiki: () => void; exportMd: (() => void) | null; remove: () => void;
  /** 0.3.1 S3: "Make cards / a test from these" — the request goes into the message field. */
  cards?: () => void; test?: () => void;
}): Record<'full' | 'compact', { bar: Array<SelectionAction>; more: Array<SelectionAction> }> & { menu: Array<MenuItem> } {
  const toWiki = list.filter(canAddToWiki).length;
  const move: SelectionAction = { id: 'move', label: 'Move to…', icon: 'folder', shortcut: '⌘⇧M', onSelect: run.move };
  const ask: SelectionAction = { id: 'ask', label: 'Ask in chat', icon: 'mention', shortcut: '⌘↩', onSelect: run.ask };
  const wiki: SelectionAction = { id: 'wiki', label: `Add to wiki · ${toWiki}`, icon: 'saveWiki', onSelect: run.addToWiki, disabled: toWiki === 0 };
  const exp: SelectionAction = {
    id: 'export', label: 'Export .md', icon: 'export', shortcut: '⌘⇧E', onSelect: run.exportMd ?? (() => undefined),
    disabled: !run.exportMd, note: run.exportMd ? undefined : 'In the desktop app',
  };
  const del: SelectionAction = { id: 'delete', label: 'Delete', icon: 'trash', shortcut: '⌘⌫', danger: true, onSelect: run.remove };
  const study: Array<SelectionAction> = [
    ...(run.cards ? [{ id: 'cards', label: 'Make cards from these', icon: 'deck' as const, onSelect: run.cards }] : []),
    ...(run.test ? [{ id: 'test', label: 'Make a test from these', icon: 'test' as const, onSelect: run.test }] : []),
  ];
  const menu: Array<MenuItem> = [
    { id: 'move', label: 'Move to…', icon: 'folder', note: '⌘⇧M', onSelect: run.move },
    { id: 'ask', label: 'Ask in chat', icon: 'mention', note: '⌘↩', onSelect: run.ask },
    ...(toWiki ? [{ id: 'wiki', label: `Add to wiki · ${toWiki}`, icon: 'saveWiki' as const, onSelect: run.addToWiki }] : []),
    { id: 'export', label: 'Export .md', icon: 'export', note: run.exportMd ? '⌘⇧E' : 'In the desktop app', disabled: !run.exportMd, onSelect: run.exportMd ?? (() => undefined) },
    ...study.map((a) => ({ id: a.id, label: a.label, icon: a.icon, onSelect: a.onSelect })),
    { id: 'delete', label: `Delete ${countOf(list.length, 'material')}`, icon: 'trash', danger: true, note: '⌘⌫', onSelect: run.remove },
  ];
  return {
    // Table (full bar, mockup lib-v1 A): Move to… · Ask in chat · Add to wiki · N · ⋯ Export · Delete.
    full: { bar: [move, ask, ...(toWiki ? [wiki] : []), del], more: [exp, ...study] },
    // Side panel (compact, lib-v2): Move to… · Ask in chat · ⋯ Add to wiki · N, Export · Delete.
    compact: { bar: [move, ask, del], more: [wiki, exp, ...study] },
    menu,
  };
}

interface MaterialSelection { sel: ListSelection; overlays: ReactNode; dragProps: (m: KbMaterialSummary) => DragRowProps }

/**
 * Everything a materials list needs to select several (0.3.1 F2/F3/F4): the hook, the bar,
 * Move to…, the delete window, the right-click menu, ⌘/ and dragging rows out.
 */
export function useMaterialSelection({ rows, resetKey, variant, onOpen }: {
  rows: ReadonlyArray<KbMaterialSummary>;
  resetKey?: unknown;
  variant: 'full' | 'compact';
  onOpen: (id: string) => void;
}): MaterialSelection {
  const batch = useMaterialBatch();
  const make = useMakeStudy();
  const exp = useExportItems();
  // Export .md (F5), or null where the host can't choose a folder.
  const runExport = exp.run;
  const exportMd = runExport ? (list: Array<KbMaterialSummary>) => { runExport(list.map((m) => ({ type: 'material' as const, id: m.id }))); } : null;
  const byId = new Map(rows.map((m) => [m.id, m]));
  const pick = (ids: Array<string>) => ids.flatMap((id) => {
    const material = byId.get(id);
    return material ? [material] : [];
  });
  const [moveIds, setMoveIds] = useState<Array<string> | null>(null);
  const [deleteIds, setDeleteIds] = useState<Array<string> | null>(null);
  const [menu, setMenu] = useState<{ ids: Array<string>; at: { x: number; y: number } } | null>(null);
  const [anchor, setAnchor] = useAnchor();
  const sel = useListSelection({
    ids: rows.map((m) => m.id),
    reasonNotSelectable: (id) => { const m = byId.get(id); return m ? materialReason(m) : null; },
    resetKey,
    onOpen,
    onAttach: (ids) => { batch.ask(pick(ids)); },
    onMove: (ids) => openMove(ids),
    onDelete: (ids) => setDeleteIds(ids),
    onExport: exportMd ? (ids) => exportMd(pick(ids)) : undefined,
    onContextMenu: (ids, at) => { if (ids.length) { setMenu({ ids, at }); } },
  });
  function openMove(ids: Array<string>) {
    // Next to the selection's Actions trigger, else the list itself.
    const fromBar = sel.controlsRef.current?.querySelector<HTMLElement>('[data-sel-actions]');
    setAnchor(fromBar ?? sel.listRef.current);
    setMoveIds(ids);
  }
  // Keep the target branch's partial-failure behaviour with the shared selection module.
  const keepSkipped = (result: BatchResult) => {
    sel.clear();
    for (const { id } of result.skipped) { sel.toggle(id); }
  };
  const selectedList = pick(sel.ordered);
  const run = (ids: () => Array<string>) => ({
    move: () => openMove(ids()),
    ask: () => { batch.ask(pick(ids())); sel.clear(); },
    addToWiki: () => { void batch.addToWiki(pick(ids())).then(sel.clear); },
    exportMd: exportMd ? () => { exportMd(pick(ids())); } : null,
    remove: () => setDeleteIds(ids()),
    cards: () => { make('cards', pick(ids()).map((m) => ({ type: 'material' as const, id: m.id, title: m.title }))); sel.clear(); },
    test: () => { make('test', pick(ids()).map((m) => ({ type: 'material' as const, id: m.id, title: m.title }))); sel.clear(); },
  });
  const [selectionBasis, setSelectionBasis] = useState<{ material: KbMaterialSummary | null } | null>(null);
  const focusedMaterial = byId.get(sel.reference ?? sel.focus ?? '') ?? rows[0] ?? null;
  if (sel.selecting && !selectionBasis) { setSelectionBasis({ material: focusedMaterial }); }
  if (!sel.selecting && selectionBasis) { setSelectionBasis(null); }
  const reference = sel.selecting && selectionBasis ? selectionBasis.material : focusedMaterial;
  const folders = useLibrary((s) => s.folders);
  const folderName = reference?.folder_name || folders.find((f) => f.id === reference?.folder_id)?.name || '';
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!sel.selecting) { return undefined; }
    let active = true;
    const update = () => { if (active) { setNow(Date.now()); } };
    queueMicrotask(update);
    const timer = setInterval(update, 10_000);
    return () => { active = false; clearInterval(timer); };
  }, [sel.selecting]);
  const week = new Date(now);
  week.setHours(0, 0, 0, 0);
  week.setDate(week.getDate() - (week.getDay() + 6) % 7);
  const sets: Array<SelectionSet> = [
    { id: 'all', label: 'All', ids: rows.map((m) => m.id) },
    { id: 'kind', label: reference ? `Same kind as focused · ${KIND_LABEL[reference.kind]}` : 'Same kind',
      ids: rows.filter((m) => m.kind === reference?.kind).map((m) => m.id) },
    { id: 'week', label: 'This week', ids: rows.filter((m) => {
      const created = Date.parse(m.created_at);
      return created >= week.getTime() && created <= now;
    }).map((m) => m.id) },
    { id: 'folder', label: folderName ? `In this folder · ${folderName}` : 'In this folder',
      ids: rows.filter((m) => m.folder_id === reference?.folder_id).map((m) => m.id) },
  ];
  const barActions = materialActions(selectedList, run(() => sel.ordered))[variant];
  const menuItems = menu ? materialActions(pick(menu.ids), run(() => menu.ids)).menu : [];

  const dragProps = (m: KbMaterialSummary): DragRowProps => ({
    draggable: true,
    onDragStart: (e) => {
      // The selection when the row is in it, else this row alone (mockup lib-v1 «Drag»).
      const ids = sel.selected.has(m.id) ? sel.ordered : [m.id];
      const list = pick(ids);
      const blocked = list.map(dragBlockReason).find(Boolean) ?? null;
      startItemsDrag(e.dataTransfer, { items: list.map((x) => ({ type: 'material', id: x.id, title: x.title, folderId: x.folder_id })), title: m.title, blocked }, e.currentTarget);
    },
    // Dropped somewhere that took it (a folder, the message field): the action is done, the selection goes.
    onDragEnd: (e) => { const took = endItemsDrag(); if (took || (e.dataTransfer && e.dataTransfer.dropEffect !== 'none')) { sel.clear(); } },
  });

  const overlays = (
    <>
      <SelectionBar selection={sel} sets={sets} hintKey="list-selection" count={sel.selected.size} variant={variant} actions={barActions.bar} more={barActions.more} onClear={sel.clear} />
      <MoveToMenu open={moveIds !== null} onClose={() => setMoveIds(null)} anchorRef={anchor} count={moveIds?.length ?? 0}
        onPick={(folderId) => { const list = pick(moveIds ?? []); setMoveIds(null); void batch.move(list, folderId).then(keepSkipped); }} />
      <DeleteMaterialsDialog list={pick(deleteIds ?? [])} open={deleteIds !== null} onClose={() => setDeleteIds(null)} onDone={keepSkipped} />
      {exp.dialog}
      <ContextMenu at={menu?.at ?? null} onClose={() => setMenu(null)} label="Material actions" items={menuItems} />
      <ShortcutsPopover open={sel.shortcutsOpen} onClose={() => sel.setShortcutsOpen(false)} anchorRef={sel.listRef}
        has={{ move: true, attach: true, delete: true, export: Boolean(exportMd) }} />
    </>
  );
  return { sel, overlays, dragProps };
}

export interface DragRowProps {
  draggable: boolean;
  onDragStart: (event: DragEvent<HTMLElement>) => void;
  onDragEnd: (event: DragEvent<HTMLElement>) => void;
}
