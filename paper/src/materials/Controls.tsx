import { AnimalLoader } from '../shared/AnimalLoader';
import { isElement } from '../shared/dom';
import { useEffect, useRef, useState } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';
import { Dialog, Icon, Popover, RenameBar, get, go, report, send, toast, useData } from '../core';
import type { KbDeletePreview, KbFolder } from '../types';
import { changed, modify } from './actions';
import type { Named, Removal } from './actions';
import { useDelayed, useFolders } from './catalog';

import { optionHTML, valueHTML, KINDS as kinds, SORTS as sorts } from './reference';
import type { Option } from './reference';
type PickerProps = {label: string; selected?: string; caption: string; onPick: (id: string, label: string) => void; disabled?: boolean};
type ListProps = Omit<PickerProps, 'caption'> & {items: ReadonlyArray<Option>; children?: ReactNode; search?: ReactNode};

function optionsKey(e: KeyboardEvent<HTMLDivElement>) {
  const options = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('[role=option]'));
  if (!options.length) {return;}
  const elements: ReadonlyArray<Element> = options;
  const i = document.activeElement ? elements.indexOf(document.activeElement) : -1;
  if (e.key === 'Enter' && i < 0) {
    e.preventDefault();
    options[0]?.click();
    return;
  }
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) {return;}
  if (i < 0 && (e.key === 'Home' || e.key === 'End')) {return;}
  e.preventDefault();
  e.stopPropagation();
  const next = e.key === 'Home' ? 0 : e.key === 'End' ? options.length - 1
    : e.key === 'ArrowUp' ? (i <= 0 ? options.length - 1 : i - 1) : (i + 1) % options.length;
  options[next]?.focus({preventScroll: true});
  options[next]?.scrollIntoView({block: 'nearest'});
}

function Options({label, selected, items, onPick, children, search}: ListProps) {
  const node = useRef<HTMLDivElement>(null);
  const ready = items.length > 0;
  useEffect(() => {
    if (!ready) {return;}
    const el = node.current;
    const focus = el?.querySelector<HTMLElement>('input') ?? el?.querySelector<HTMLElement>('[aria-selected=true]')
      ?? el?.querySelector<HTMLElement>('[role=option]');
    focus?.focus({preventScroll: true});
    focus?.scrollIntoView({block: 'nearest'});
  }, [ready]);
  return <div ref={node} className="dd50__in" role="listbox" aria-label={label} onKeyDown={optionsKey}>
    {search}
    <div className="dd50__list">
      <div style={{display: 'contents'}} onClick={e => {
        if (!isElement(e.target)) {return;}
        const value = e.target.closest<HTMLElement>('[data-act="dd50-pick"]')?.dataset.v;
        const found = items.find(row => row[0] === value);
        if (found) {onPick(found[0], found[1]);}
      }} dangerouslySetInnerHTML={{__html: items.map(item => optionHTML(item, selected)).join('')}}/>
      {children}
    </div>
  </div>;
}

function Folders(props: Omit<PickerProps, 'caption'>) {
  const [query, setQuery] = useState('');
  const q = useDelayed(query);
  const {items, footer, loading} = useFolders(q);
  const rows = q === query ? items : items.filter(row =>
    row.name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  const search = (query || q || items.length > 8) && <label className="dd50__q">
    <Icon name="search"/><input placeholder="Search" aria-label="Search Folder" value={query} maxLength={255}
      autoComplete="off" onChange={event => setQuery(event.target.value)} />
  </label>;
  return <Options {...props} search={search}
    items={rows.map(row => [row.id, row.name, `${row.material_count} materials`] as const)}>
    {footer}
    {!items.length && !loading && !footer && <p className="dd50__none">Nothing matches «{query}»</p>}
  </Options>;
}

export function Picker({caption, selected, label, onPick, disabled}: PickerProps) {
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  function close() { setAnchor(null); }
  const props = {label, selected, onPick(id: string, name: string) {
    anchor?.focus({preventScroll: true});
    close();
    if (selected !== id) {onPick(id, name);}
  }};
  return <>
    {label === 'Kind' ? <button type="button" className="chip m50t__k" aria-haspopup="listbox" aria-label={label}
      aria-expanded={!!anchor} onClick={e => setAnchor(anchor ? null : e.currentTarget)}>
      {caption}<Icon name="chevron-down"/>
    </button> : <button type="button" className="dd50" disabled={disabled} aria-haspopup="listbox" aria-label={label}
      aria-expanded={!!anchor} data-act="dd50" onClick={e => setAnchor(anchor ? null : e.currentTarget)}
      dangerouslySetInnerHTML={{__html: valueHTML(caption)}}/>}
    {anchor && <Popover className="dd50w" align="end" anchor={anchor} onClose={close}>
      {label === 'Folder' ? <Folders {...props}/> : <Options {...props} items={label === 'Kind' ? kinds : sorts}/>}
    </Popover>}
  </>;
}

export type Edit = {op: 'create' | 'rename-folder' | 'delete-folder'; folder?: KbFolder}
  | {op: 'rename' | 'move'; materials: Array<Named>};
const titles = {create: 'New folder', 'rename-folder': 'Rename folder', 'delete-folder': 'Remove folder',
  rename: 'Rename material', move: 'Move to folder'};

export function EditDialog({action, onClose, onDone}: {action: Edit; onClose: () => void; onDone: () => void}) {
  const folder = 'folder' in action ? action.folder : undefined;
  const materials = 'materials' in action ? action.materials : [];
  const [name, setName] = useState(folder?.name ?? materials[0]?.title ?? '');
  const [target, setTarget] = useState<Named>();
  const [busy, setBusy] = useState(false);
  const deleting = action.op === 'delete-folder';
  const moving = action.op === 'move';
  const ok = deleting || (moving ? !!target : !!name.trim());
  async function rename(next: string) {
    if (folder) {
      await send('PATCH', '/kb/folders/' + encodeURIComponent(folder.id), {name: next});
      changed();
    } else {await modify(materials.map(m => m.id), {title: next});}
  }
  async function submit() {
    if (!ok || busy) {return;}
    setBusy(true);
    try {
      if (action.op === 'create') {
        const created = await send<KbFolder>('POST', '/kb/folders', {name: name.trim()});
        changed();
        go('materials', {f: created.id});
      } else if (folder) {
        await send('DELETE', '/kb/folders/' + encodeURIComponent(folder.id));
        changed();
      } else {
        await modify(materials.map(m => m.id), {folder_id: target?.id});
        if (moving) {toast(`Moved to «${target?.title}»`, 'ok');}
      }
      onDone();
    } catch (error) { report(error); } finally { setBusy(false); }
  }
  if (action.op === 'rename' || action.op === 'rename-folder') {
    return <RenameBar title={titles[action.op]} value={name} onSave={rename} onClose={onClose}/>;
  }
  return <Dialog title={titles[action.op]} onClose={() => !busy && onClose()}>
    <form onSubmit={e => { e.preventDefault(); void submit(); }}>
      {deleting ? <p>Remove the empty folder «{folder?.name}»?</p>
        : moving ? <Picker label="Folder" disabled={busy} selected={target?.id} caption={target?.title ?? 'Choose'}
          onPick={(id, title) => setTarget({id, title})}/>
        : <label className="field line"><input autoFocus aria-label="Name" value={name}
          maxLength={255} onFocus={e => e.currentTarget.select()} onChange={e => setName(e.target.value)}/></label>}
      <div className="dialog__foot">
        <button type="button" className="btn ghost" onClick={onClose} disabled={busy}>Cancel</button>
        <button type="submit" className="btn fill" disabled={!ok || busy}>{busy && <AnimalLoader size="icon"/>}{deleting ? 'Remove' : moving ? 'Move' : action.op === 'create' ? 'Create' : 'Save'}</button>
      </div>
    </form>
  </Dialog>;
}

export function RemovalDialog({removal, close}: {removal: Removal; close: () => void}) {
  const {items, done} = removal;
  const [busy, setBusy] = useState(false);
  const single = items.length === 1 ? items[0] : undefined;
  const preview = useData(single ? 'materials:delete:' + single.id : null, () =>
    get<KbDeletePreview>('/kb/materials/' + encodeURIComponent(single?.id ?? '') + '/delete-preview'));
  const detail = preview.data;
  async function remove() {
    if (busy) {return;}
    setBusy(true);
    try {
      await modify(items.map(row => row.id));
      close();
      done();
    } catch (error) { close(); report(error); }
  }
  return <Dialog title={single ? 'Remove material' : 'Remove materials'} onClose={() => !busy && close()}>
    <p>{single ? `Remove «${single.title}»?` : `Remove ${items.length} materials and their wiki references?`} This can’t be undone.</p>
    {preview.loading && <AnimalLoader size="panel" label="Loading details…"/>}
    {detail && <p>{detail.pages_removed.length} wiki pages removed · {detail.pages_changed.length} updated · {detail.user_notes_kept} user notes kept</p>}
    {preview.error && <p role="alert">{preview.error.message}{' '}
      <button type="button" className="btn ghost sm" onClick={preview.reload}>Retry</button></p>}
    <div className="dialog__foot">
      <button type="button" className="btn ghost" disabled={busy} onClick={close}>Cancel</button>
      <button type="button" className="btn fill" disabled={busy || (!!single && !detail)} onClick={() => void remove()}>{busy && <AnimalLoader size="icon"/>}Remove</button>
    </div>
  </Dialog>;
}
