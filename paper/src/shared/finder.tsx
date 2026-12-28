import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { HTMLAttributes, MouseEvent, PropsWithChildren } from 'react';
import { createPortal } from 'react-dom';
import {canFocus, isElement, slot} from './dom';
import { Icon } from './icons';
import { report } from './state';

type Options<T> = {
  ids: Array<string>;
  // Select across a paged result without mounting the off-screen rows.
  all?: {scope: unknown; revision?: unknown; retainVisible?: boolean; load?: (signal: AbortSignal) => Promise<Map<string,T>>};
  onOpen:(id:string)=>void;
  previewId?: string;
  onSelect?:()=>void;
  onDoubleClick?:(id:string)=>void;
  onPreview?:(id:string)=>void;
  onRename?:(id:string)=>void;
  onDelete?:(ids:Array<string>)=>void;
  onContext?:(id:string, event:MouseEvent<HTMLElement>)=>void;
  onCopy?:(ids:Array<string>)=>void;
  onMove?:(ids:Array<string>)=>void;
};
function interactive(target: EventTarget | null, root: HTMLElement) {
  if (!isElement(target)) {return false;}
  const control = target.closest('input,button,textarea,[contenteditable=true],a,[role=switch]');
  return control && control !== root && root.contains(control);
}

export function useFinder<T = never>(opts: Options<T>) {
  const group = useId();
  const [picked, set] = useState<ReadonlySet<string>>(() => new Set());
  const [records, remember] = useState<ReadonlyMap<string,T>>();
  const anchor = useRef<string | null>(null);
  const request = useRef<AbortController>();
  const copyAfterLoad = useRef(false);
  const stop = useCallback(() => {
    request.current?.abort();
    request.current = undefined;
    copyAfterLoad.current = false;
  }, []);
  const clear = useCallback(() => {
    stop();
    remember(undefined);
    set(prev => prev.size ? new Set() : prev);
    anchor.current = null;
  }, [stop]);
  const {scope, revision, retainVisible, load} = opts.all ?? {};
  const {ids, onCopy} = opts;
  const previous = useRef({scope, revision});
  // Sidebars and main tables share the bottom toolbar. Moving to a different
  // list must also cancel any unfinished Select All in the previous one.
  useEffect(() => {
    const changed = (event: Event) => {
      if (!isElement(event.target)) {return;}
      const owner = event.target.closest('[data-finder]')?.getAttribute('data-finder');
      if (owner && owner !== group && (request.current || picked.size)) {clear();}
    };
    document.addEventListener('focusin', changed);
    document.addEventListener('pointerdown', changed);
    return () => {
      document.removeEventListener('focusin', changed);
      document.removeEventListener('pointerdown', changed);
    };
  }, [group, clear, picked.size]);
  useLayoutEffect(() => stop, [stop]);
  const selected = useMemo(() => {
    if (!picked.size || records) {return picked;}
    const now = new Set(opts.ids);
    return new Set([...picked].filter(id => now.has(id)));
  },[picked,opts.ids,records]);
  const collect = useCallback(() => {
    const copy = copyAfterLoad.current;
    clear();
    // A refreshed list may now fit on one page.
    if (!load) {
      set(new Set(ids));
      if (copy) {onCopy?.(ids);}
      return;
    }
    copyAfterLoad.current = copy;
    const job = new AbortController();
    request.current = job;
    document.addEventListener('keydown', e => {
      if (e.key === 'Escape') {clear();}
    }, {signal:job.signal});
    void load(job.signal).then(result => {
      if (job.signal.aborted) {return;}
      remember(result);
      set(new Set(result.keys()));
    }).catch((error:unknown) => {
      if (!job.signal.aborted) {clear(); report(error);}
    });
  }, [clear,ids,load,onCopy]);
  useLayoutEffect(() => {
    const sameScope = previous.current.scope === scope;
    if (sameScope && previous.current.revision === revision) {return;}
    previous.current = {scope, revision};
    if (sameScope && request.current && !records) {collect(); return;}
    // A session refresh can leave every hand-picked chat in the visible list.
    // In that case actions resolve them again against the new summaries.
    if (retainVisible && !records && !request.current && picked.size && selected.size === picked.size) {return;}
    // An index or agent refresh invalidates the batch. A following Delete
    // must not fall through to whichever one of its rows still has focus.
    const focused = document.activeElement;
    if ((picked.size || request.current) && canFocus(focused) && focused.dataset.finder === group) {
      focused.blur();
    }
    clear();
  }, [scope,revision,collect,clear,group,picked.size,selected.size,records,retainVisible]);
  useLayoutEffect(() => {
    if (records && request.current) {
      request.current.abort();
      request.current = undefined;
    }
    if (records && copyAfterLoad.current) {
      copyAfterLoad.current = false;
      onCopy?.([...selected]);
    }
  }, [records,selected,onCopy]);
  function selectAll() {
    opts.onSelect?.();
    if (request.current) {return;}
    if (!load || records) {set(new Set(records?.keys() ?? ids)); return;}
    collect();
  }
  const active = selected.size > 0;
  useEffect(() => {
    if (!active) {return;}
    const escape = (e:KeyboardEvent) => {
      if (!e.defaultPrevented && e.key === 'Escape' && !document.querySelector('.pop,.scrim')) {clear();}
    };
    document.addEventListener('keydown',escape);
    return () => document.removeEventListener('keydown',escape);
  },[active,clear]);

  function select(id:string, multi:boolean, shift:boolean) {
    opts.onSelect?.();
    stop();
    const pivot = anchor.current && opts.ids.indexOf(anchor.current);
    const item = opts.ids.indexOf(id);
    if (shift && typeof pivot === 'number' && pivot >= 0 && item >= 0) {
      const slice = opts.ids.slice(Math.min(pivot,item),Math.max(pivot,item)+1);
      if (!multi) {remember(undefined);}
      set(new Set(multi ? [...selected,...slice] : slice));
    } else {
      const next = new Set(multi ? selected : []);
      if (multi && !next.size && opts.previewId && opts.ids.includes(opts.previewId)) {next.add(opts.previewId);}
      if (next.has(id)) {next.delete(id);}
      else {next.add(id);}
      if (!multi || !next.size) {remember(undefined);}
      set(next);
      anchor.current = id;
    }
  }
  function row(id:string): HTMLAttributes<HTMLElement> & {'data-finder':string; 'data-row':string} {
    return {
      'data-finder': group, 'data-row':id, 'aria-selected':selected.has(id),
      tabIndex:0,
      onClick(e) {
        if (e.defaultPrevented || interactive(e.target,e.currentTarget)) {return;}
        if (e.metaKey || e.ctrlKey || e.shiftKey) {
          e.preventDefault();
          select(id,e.metaKey || e.ctrlKey,e.shiftKey);
        } else {
          clear(); anchor.current=id;
          opts.onOpen(id);
        }
      },
      onMouseDown(e) { if (e.shiftKey && !interactive(e.target,e.currentTarget)) {e.preventDefault();} },
      onDoubleClick(e) {
        if (!interactive(e.target,e.currentTarget) && !e.shiftKey && !e.metaKey && !e.ctrlKey) {opts.onDoubleClick?.(id);}
      },
      onContextMenu(e) {
        if (!opts.onContext || interactive(e.target,e.currentTarget)) {return;}
        e.preventDefault();
        if (!selected.has(id)) {select(id,false,false);}
        opts.onContext(id,e);
      },
      onKeyDown(e) {
        if (e.defaultPrevented || interactive(e.target,e.currentTarget)) {return;}
        const mod = e.metaKey || e.ctrlKey;
        const items = selected.has(id) ? [...selected] : [id];
        const key = e.key;
        if (mod && e.code === 'KeyA') {selectAll();}
        else if (request.current && mod && e.code === 'KeyC') {copyAfterLoad.current = true;}
        else if (request.current && (key === 'Delete' || key === 'Backspace' || key === 'Enter' ||
          key === 'F2' || (mod && e.code === 'KeyM'))) {
          // A pending selection must never silently turn a batch action into a single-row change.
          report('Wait for the selection to finish.');
        }
        else if (mod && e.code === 'KeyC' && opts.onCopy) {opts.onCopy(items);}
        else if (mod && e.code === 'KeyM' && opts.onMove) {opts.onMove(items);}
        else if (((mod && key === 'Backspace') || key === 'Delete') && opts.onDelete) {opts.onDelete(items);}
        else if (key === 'Enter' || key === 'F2') {(mod ? opts.onOpen : opts.onRename ?? opts.onOpen)(id);}
        else if (mod && (e.code === 'KeyO' || key === 'ArrowDown')) {opts.onOpen(id);}
        else if (key === ' ') {(opts.onPreview ?? opts.onOpen)(id);}
        else if (key === 'Escape') {clear();}
        else if (['ArrowDown','ArrowUp','Home','End'].includes(key)) {
          const index = opts.ids.indexOf(id);
          const next = key === 'Home' ? opts.ids[0] : key === 'End' ? opts.ids.at(-1)
            : opts.ids[index+(key === 'ArrowDown' ? 1 : -1)];
          if (next) {
            anchor.current ??= id;
            if (e.shiftKey) {select(next,mod,true);}
            else { clear(); anchor.current = next; }
            document.querySelector<HTMLElement>('[data-finder="'+CSS.escape(group)+'"][data-row="'+CSS.escape(next)+'"]')?.focus();
          }
        } else {return;}
        e.preventDefault();
        e.stopPropagation();
      },
    };
  }
  return { selected, clear, row, records, isPending: () => !!request.current };
}

export function SelectionBar({children,count,onClose}:PropsWithChildren<{count:number;onClose:()=>void}>) {
  const frame = document.querySelector('.kb-app');
  return count && frame ? createPortal(
    <div className="paper-selection" role="toolbar" aria-label="Selection actions">
      <span className="tnum">{count} selected</span>
      {children}
      <button type="button" className="ib" onClick={onClose} aria-label="Clear selection"><Icon name="x"/></button>
    </div>,frame) : null;
}

export function RenameBar({title,value,onSave,onClose,maxLength=255}:{
  title:string; value:string; onSave:(next:string)=>void|Promise<void>; onClose:()=>void; maxLength?:number;
}) {
  const [busy,setBusy]=useState(false);
  const [name,edit]=useState(value);
  const field=useRef<HTMLInputElement>(null);
  useEffect(()=>{
    const previous=document.activeElement;
    field.current?.focus();
    field.current?.select();
    return ()=>{
      // A click in another pane already moved focus. Do not send keyboard
      // events back to the control that originally opened this portal.
      if(document.activeElement===document.body && canFocus(previous) && previous.isConnected){
        previous.focus({preventScroll:true});
      }
    };
  },[]);
  useEffect(()=>{
    if(busy){return;}
    function cancel(event:KeyboardEvent){
      if(event.key!=='Escape'||event.isComposing||event.defaultPrevented||document.querySelector('.pop,.scrim')){return;}
      event.preventDefault();
      onClose();
    }
    document.addEventListener('keydown',cancel);
    return ()=>document.removeEventListener('keydown',cancel);
  },[busy,onClose]);
  return createPortal(<form className="paper-selection paper-rename" role="dialog" aria-label={title}
    onSubmit={event=>{
      event.preventDefault();
      if(busy||!name.trim()||name.trim().length>maxLength){return;}
      if(name.trim()===value){onClose();return;}
      setBusy(true);
      void Promise.resolve().then(()=>onSave(name.trim())).then(()=>{
        if(field.current?.isConnected){onClose();}
      },(error:unknown)=>{report(error);setBusy(false);});
    }}
    onKeyDown={event=>{
      if(!busy && !event.nativeEvent.isComposing && event.key==='Escape'){
        event.preventDefault();event.stopPropagation();onClose();
      }
    }}>
    <Icon name="pencil"/>
    <input ref={field} disabled={busy} value={name} onChange={event=>edit(event.target.value)} aria-label={title}
      maxLength={maxLength} aria-invalid={name.trim().length>maxLength || undefined}/>
    {name.trim().length>maxLength && <span role="alert">Use at most {maxLength} characters.</span>}
    <button className="btn sm" type="button" disabled={busy} onClick={onClose}>Cancel</button>
    <button className="btn fill sm" type="submit" disabled={busy||!name.trim()||name.trim().length>maxLength}>Save</button>
  </form>,slot('.kb-app'));
}
