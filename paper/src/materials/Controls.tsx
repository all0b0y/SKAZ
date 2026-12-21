import { AnimalLoader } from '../shared/AnimalLoader';
import { isElement } from '../shared/dom';
import { useEffect, useId, useRef, useState } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';
import { Dialog, Icon, Popover, RenameBar, go, report, send, toast, useData } from '../core';
import type { KbFolder } from '../types';
import { changed, modify, modifyOne } from './actions';
import type { Named, Removal, Outcome } from './actions';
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
    items={rows.map(row => [row.id, row.name, `${row.material_count} ${row.material_count===1?'material':'materials'}`] as const)}>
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
  | {op: 'rename' | 'move'; materials: Array<Named>; destination?: Named};
const titles = {create: 'New folder', 'rename-folder': 'Rename folder', 'delete-folder': 'Remove folder',
  rename: 'Rename material', move: 'Move to folder'};

type EditProps = {action: Edit; onClose: () => void; onDone: () => void};
export function EditDialog(props:EditProps) {
  const {action}=props;
  const target='materials' in action ? action.materials.map(m=>[m.id,m.title,m.folder_id]) : action.folder;
  return <Editor key={JSON.stringify([action.op,target])} {...props}/>;
}

function Editor({action,onClose,onDone}:EditProps) {
  const folder = 'folder' in action ? action.folder : undefined;
  const materials = 'materials' in action ? action.materials : [];
  const [name, setName] = useState(folder?.name ?? materials[0]?.title ?? '');
  const [target, setTarget] = useState<Named|undefined>('destination' in action ? action.destination : undefined);
  const [results,setResults]=useState<Array<Outcome>>([]);
  const completed=new Set(results.filter(row=>!row.error).map(row=>row.item.id));
  const remaining=materials.filter(item=>!completed.has(item.id));
  const [busy, setBusy] = useState(false);
  const deleting = action.op === 'delete-folder';
  const moving = action.op === 'move';
  const ok = deleting || (moving ? !!target : !!name.trim());
  async function rename(next: string) {
    if (folder) {
      await send('PATCH', '/kb/folders/' + encodeURIComponent(folder.id), {name: next}, {expected_name:folder.name});
      changed();
    } else if (materials[0]) {await modifyOne(materials[0], {title: next});}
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
        await send('DELETE', '/kb/folders/' + encodeURIComponent(folder.id), undefined, {expected_name:folder.name});
        changed();
      } else {
        if (!target) {return;}
        const next=await modify(remaining,{folder_id:target.id});
        if (next.some(row=>row.error || row.warnings?.length) || results.length || materials.length>1) {
          setResults(previous=>[...previous.filter(row=>!row.error),...next]);
          return;
        }
        toast('Moved to «'+target.title+'»','ok');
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
        : moving ? <Picker label="Folder" disabled={busy || !!results.length} selected={target?.id} caption={target?.title ?? 'Choose'}
          onPick={(id, title) => setTarget({id, title})}/>
        : <label className="field line"><input autoFocus aria-label="Name" value={name}
          maxLength={255} onFocus={e => e.currentTarget.select()} onChange={e => setName(e.target.value)}/></label>}
      {results.length>0 && <ul className="mt-outcomes" aria-live="polite">{results.map(({item,error,warnings})=>
        <li key={item.id}><b>{item.title}</b> · {error || 'Moved'} {warnings?.join(' · ')}</li>)}</ul>}
      <div className="dialog__foot">
        <button type="button" className="btn ghost" onClick={results.length ? onDone : onClose} disabled={busy}>{results.length?'Done':'Cancel'}</button>
        {(!moving || !!remaining.length) && <button type="submit" className="btn fill" disabled={!ok || busy}>{busy && <AnimalLoader size="icon"/>}{deleting ? 'Remove' : moving ? results.length ? 'Retry failed' : 'Move' : 'Create'}</button>}
      </div>
    </form>
  </Dialog>;
}

type AffectedPage = {id:string;title:string;kind:string};
type Forecast = {
  revision:string;
  items:Array<Named & {error:string|null}>;
  pages_removed:Array<AffectedPage>;
  pages_changed:Array<AffectedPage>;
  user_notes_kept:number;
  reader_marks_removed?:number;
  claims_removed:number;
  connections_removed:number;
};

export function RemovalDialog({removal,close}:{removal:Removal;close:()=>void}) {
  return <ConfirmRemoval key={JSON.stringify(removal.items.map(x=>x.id))} removal={removal} close={close}/>;
}

function ConfirmRemoval({removal,close}:{removal:Removal;close:()=>void}) {
  const token=useId();
  const [pending,setPending]=useState(removal.items);
  const [removed,setRemoved]=useState<Array<Named>>([]);
  const [busy,setBusy]=useState(false);
  const [checking,setChecking]=useState(false);
  const [failure,setFailure]=useState('');
  const serial=useRef(0);
  const ids=pending.map(item=>item.id);
  const single=pending.length===1?pending[0]:undefined;
  const previewKey='materials:delete:'+token+JSON.stringify(ids);
  const preview=useData(ids.length?previewKey:null,async()=>{
    const generation=++serial.current;
    setChecking(true);
    try {
      const result=await send<Forecast>('POST','/kb/paper/materials/delete-preview',{ids});
      const seen=new Set(result.items.map(item=>item.id));
      if (!result.revision || result.items.length!==ids.length || seen.size!==ids.length || !ids.every(id=>seen.has(id))) {
        throw new Error('The selection changed. Check it again.');
      }
      return result;
    } finally {if (serial.current===generation) {setChecking(false);}}
  });
  const detail=preview.loading || preview.error || checking ? undefined:preview.data;
  const allowed=detail?.items.filter(row=>!row.error) ?? [];
  async function remove() {
    if (busy || !detail || !allowed.length) {return;}
    setBusy(true);
    setFailure('');
    try {
      const result=await send<Forecast>('POST','/kb/paper/materials/delete-confirm',{ids,revision:detail.revision});
      const retry=result.items.filter(row=>row.error);
      const succeeded=result.items.filter(row=>!row.error);
      setRemoved(list=>[...list,...succeeded]);
      setPending(retry);
      changed(previewKey);
      if (succeeded.length) {
        window.dispatchEvent(new CustomEvent('paper:materials-deleted',{detail:succeeded.map(item=>item.id)}));
        removal.done();
      }
      if (removal.items.length===1 && !retry.length) {close();}
    } catch (error) {
      setFailure(error instanceof Error ? error.message : 'Could not remove the selection.');
      preview.reload();
    } finally {setBusy(false);}
  }
  return <Dialog title={removal.items.length===1?'Remove material':'Remove materials'} onClose={()=>!busy && close()}>
    {removed.length>0 && <ul className="mt-outcomes" aria-live="polite">
      {removed.map(item=><li key={item.id}>{item.title} · Removed</li>)}</ul>}
    {!!ids.length && <p>{single ? 'Remove «'+single.title+'»?' : 'Remove '+ids.length+' materials?'} This can’t be undone.</p>}
    {failure && <p role="alert">{failure}</p>}
    {(preview.loading || checking) && <AnimalLoader size="panel" label="Loading details…"/>}
    {detail && <>
      {(ids.length>1 || detail.items.some(item=>item.error || item.title!==single?.title)) &&
        <ul className="mt-outcomes">{detail.items.map(item=><li key={item.id}>
          {item.title} · {item.error ? 'Skipped — '+item.error : 'Will be removed'}</li>)}</ul>}
      <p>{detail.pages_removed.length} Wiki pages removed · {detail.pages_changed.length} updated · {detail.user_notes_kept} user notes kept</p>
      {!!detail.reader_marks_removed && <p>{detail.reader_marks_removed} {detail.reader_marks_removed===1?'reader mark':'reader marks'} removed</p>}
      <p>{detail.claims_removed} claims removed · {detail.connections_removed} connections removed</p>
      {!!(detail.pages_removed.length || detail.pages_changed.length) && <details>
        <summary>Review affected pages</summary><ul className="mt-outcomes">
          {detail.pages_removed.map(page=><li key={page.id}>{page.title} · Remove</li>)}
          {detail.pages_changed.map(page=><li key={page.id}>{page.title} · Update</li>)}
        </ul>
      </details>}
    </>}
    {preview.error && <p role="alert">{preview.error.message}</p>}
    <div className="dialog__foot">
      <button type="button" className="btn ghost" disabled={busy} onClick={close}>{removed.length?'Done':'Cancel'}</button>
      {(preview.error || detail?.items.some(item=>item.error)) &&
        <button type="button" className="btn ghost sm" disabled={busy || checking} onClick={preview.reload}>Retry</button>}
      {!!ids.length && <button type="button" className="btn fill" disabled={busy || !allowed.length} onClick={()=>void remove()}>
        {busy && <AnimalLoader size="icon"/>}{allowed.length && allowed.length<ids.length ? 'Remove '+allowed.length : 'Remove'}
      </button>}
    </div>
  </Dialog>;
}
