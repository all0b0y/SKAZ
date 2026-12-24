import { AnimalLoader } from '../shared/AnimalLoader';
import { isPageHidden } from '../shared/visibility';
import { isElement } from '../shared/dom';
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { MouseEvent } from 'react';
import { Icon, Popover, SelectionBar, Side, addMaterial, get, go, invalidate, report, toast, useData, useFinder, useRoute } from '../core';
import type { KbFolder } from '../types';
import { label, quantity } from './labels';
import { copyTitles, modifyOne, requestRemoval } from './actions';
import type { Named } from './actions';
import { Pending } from './Pending';
import { catalog, collectMaterials, kindOf, stageLabel, useDelayed, useFolder, useFolders, usePages } from './catalog';
import type { Counts, Material, Page, Stats } from './catalog';
import { KINDS as kinds, SORTS as sorts, statuses } from './reference';
import { HalftoneSymbol } from './Halftone';
import { EditDialog, Picker } from './Controls';
import { UndatedMaterials } from './FindDates';
import type { Edit } from './Controls';
import { Inspector, Row, Shelf } from './Views';
import { PublicationPopover } from '../explore/Publication';
import { YearFilter } from '../shared/YearFilter';
import { Strip } from '../shell/Strip';
import type { Years } from '../shared/YearFilter';
import './materials.css';

const Palette = lazy(() => import('../search/Palette'));
const Reader = lazy(() => import('../wiki/Reader'));
type Menu = {anchor: HTMLElement; id?: string; folder?: KbFolder; folderMenu: boolean};
type Change = (edits: Record<string, string | undefined>) => void;
const queryKey = 'materials:paper:list:';
const dragType = 'application/x-skaz-materials';

type Scope={q?:string; folder_id?:string; kind:string; year_from?:number; year_to?:number; include_unknown?:boolean};
function Processing({total,scope,showAll}: {total: number; scope:Scope; showAll:()=>void}) {
  const {data, reload, error} = useData('materials:paper:busy:'+JSON.stringify(scope),
    () => get<Page<Material>>(catalog, {...scope,status: 'processing', limit: 12}));
  const previous = useRef<Array<string>>();
  useEffect(() => {
    if (!data || error) {return;}
    const ids = data.items.map(item => item.id);
    const removed = previous.current?.some(id => !ids.includes(id));
    previous.current = ids;
    if (removed || data.items.length < Math.min(total, 12)) {
      invalidate('materials:paper:stats');
      invalidate(queryKey);
      invalidate('wiki');
    }
  },[data,error,total]);
  useEffect(()=>{
    if (!error && !data?.items.length) {return;}
    let timer = 0;
    function schedule() {
      clearTimeout(timer);
      if (!isPageHidden()) {timer = window.setTimeout(reload, error ? 7000 : 3500);}
    }
    schedule();
    document.addEventListener('paper-visibility', schedule);
    return () => { clearTimeout(timer); document.removeEventListener('paper-visibility', schedule); };
  }, [data, error, reload, total]);
  if (!error && !data?.items.length) {return null;}
  return <section className="m50b" aria-label="SKAZ is reading"><h3 className="m50b__h"><AnimalLoader size="inline"/> SKAZ is reading</h3>
    {error && <p role="alert">Couldn’t check progress. <button type="button" className="lnk" onClick={reload}>Retry</button></p>}
    <ul className="m50b__l">{data?.items.map(item => <li className="m50b__o" key={item.id} data-id={item.id}>
      <span className="m50b__k"><Icon name={kindOf(item)[0]}/></span>
      <span className="t"><b>{item.title}</b><small>{stageLabel(item)}</small></span>
      <span className="m50b__bar"><i style={{width: (item.progress ?? 0) + '%'}}/></span>
      <span className="tnum m50b__p">{item.progress === null ? '—' : item.progress + '%'}</span>
    </li>)}</ul>
    {data?.more && <button type="button" className="lnk" onClick={showAll}>Processing · {data.total??total}</button>}
  </section>;
}

/** The same bar over the list and over an open material: what the library holds, and the way to add to it. */
function Bar({folder, up, count, ready}: {folder?: KbFolder; up?: () => void; count?: number; ready?: number}) {
  const {p} = useRoute();
  return <Strip section="materials" now={folder?.name} up={up} meta={count!==undefined && <>
    <span><b>{count}</b>{quantity(count,'material').slice(String(count).length)}</span>
    {ready!==undefined && <span><b>{ready}</b> {label('ready','готово')}</span>}
  </>}>
    <button type="button" className="btn fill sm" data-act="add-material" onClick={()=>addMaterial(p.f)}>
      <Icon name="plus"/>{label('Add material','Добавить материал')}
    </button>
  </Strip>;
}

type BrowserProps = {q: string; folder?: KbFolder; stats?: Stats; setMenu: (menu: Menu | null) => void; menu: Menu | null;
  edit: (action: Edit) => void; update: Change; drag: (items: Array<Named>) => void; onCounts:(counts?:Counts)=>void};

function Browser({q, folder, stats, update, menu, setMenu, edit, drag, onCounts}: BrowserProps) {
  const {p} = useRoute();
  const [date, showDate] = useState<{anchor:HTMLElement; id:string}>();
  const [palette,setPalette]=useState(false);
  const closeSearch=useCallback(()=>setPalette(false),[]);
  const from = Number(p.year_from), to = Number(p.year_to);
  const range = Number.isInteger(from) && Number.isInteger(to) && from > 0 && from <= to && to <= 9999
    ? {from,to} : undefined;
  const include = p.include_unknown !== 'false';
  useEffect(()=>{
    function updateDate({detail}:WindowEventMap['paper:publication']) {
      if (!detail.materialId) {return;}
      invalidate(queryKey);
      invalidate('materials:paper:focus:'+detail.materialId);
    }
    window.addEventListener('paper:publication',updateDate);
    return ()=>window.removeEventListener('paper:publication',updateDate);
  },[]);
  const kind = kinds.find(([id]) => id === p.mk) ?? kinds[0];
  const sort = sorts.find(([id]) => id === p.ms) ?? sorts[0];
  const shelf = p.mv === 'shelf';
  const scope = {q:q||undefined,folder_id:p.f,kind:kind[0],year_from:range?.from,
    year_to:range?.to,include_unknown:range ? include : undefined};
  const query = {...scope,status:statuses.find(([id])=>id===p.st)?.[0],sort:sort[0],limit:40};
  const filtered = !!(range || q || query.status || kind[0]!=='all');
  const processing = !p.f && !filtered ? stats?.processing : undefined;
  const key = queryKey + JSON.stringify(query);
  const load = (after?: Material, limit = query.limit) =>
    get<Page<Material>>(catalog, {...query, limit, after_key: after?.key, after_id: after?.id});
  const {items, root, hasMore, footer, failed, loading} = usePages<Material>(key, load, 'Loading materials…');
  useLayoutEffect(()=>{onCounts(root?.counts);},[root,onCounts]);
  const busyCount=root?.counts?.processing ?? (root?.counts ? 0 : processing ?? 0);
  const count=root?.total ?? (!hasMore && root ? items.length : undefined);
  // Folder totals come from the public index. A search, kind or status narrows
  // the set, so use the count from the very same query as its first page.
  const folderYears = {folder_id:p.f,year_from:range?.from,year_to:range?.to};
  const counts = useData(range && !q && !query.status && kind[0] === 'all'
    ? queryKey + 'counts:' + JSON.stringify(folderYears) : null,
    () => get<{unknown:number}>('/kb/materials/publication-counts',folderYears));
  const unknown = root?.unknown_count ?? counts.data?.unknown;
  const index = useMemo(() => new Map(items.map(item => [item.id, item])), [items]);
  const ids = useMemo(() => [...index.keys()], [index]);
  const [picked, setPicked] = useState<string | undefined>(p.sel || p.focus);
  const focus = p.focus || p.sel;
  const {data: focused} = useData(focus && !index.has(focus) && picked === focus ? 'materials:paper:focus:' + focus : null,
    () => get<Page<Material>>(catalog, {id: focus, limit: 1}));
  const selected = picked && (index.get(picked) ?? (focus === picked && focused?.items[0]));
  const last=useRef<{id:string;index:number}>();
  useLayoutEffect(()=>{
    if (!picked) {last.current=undefined;return;}
    const position=ids.indexOf(picked);
    if (position>=0) {last.current={id:picked,index:position};return;}
    if (last.current?.id!==picked || failed || loading || !root) {return;}
    const neighbor=ids[Math.min(last.current.index,ids.length-1)];
    setPicked(neighbor);
    last.current=undefined;
    toast('This material is no longer in the current list.');
    if (neighbor) {document.querySelector<HTMLElement>('.mt50w [data-row="'+CSS.escape(neighbor)+'"]')?.focus({preventScroll:true});}
  },[picked,ids,failed,loading,root]);
  function withMaterials(keys: Array<string>, apply: (rows: Array<Named>) => void) {
    const rows: Array<Named> = [];
    for (const id of keys) {
      const row = index.get(id) ?? finder.records?.get(id);
      if (!row) {
        finder.clear();
        report('The list changed. Select the materials again.');
        return;
      }
      rows.push(row);
    }
    if (rows.length) {apply(rows);}
  }
  const open = (id: string) => update({m: id, focus: undefined, sel: undefined});
  const rename = (id: string) => withMaterials([id], materials => edit({op: 'rename', materials}));
  const move = (keys: Array<string>) => withMaterials(keys, materials => edit({op: 'move', materials}));
  const remove = (keys: Array<string>) => withMaterials(keys, materials =>
    requestRemoval(materials, () => { finder.clear(); setPicked(undefined); }));
  const copy = (keys: Array<string>) => withMaterials(keys, copyTitles);
  const finder: ReturnType<typeof useFinder<Named>> = useFinder<Named>({
    previewId:picked, onSelect:()=>setPicked(undefined), all: {scope: root, retainVisible:true, load: hasMore ? signal => collectMaterials(items, signal, load) : undefined},
    ids, onOpen: setPicked, onDoubleClick: open, onPreview: setPicked, onRename: rename, onMove: move, onDelete: remove,
    onContext: (id, e) => setMenu({anchor: e.currentTarget, id, folderMenu: false}), onCopy: copy,
  });
  const chosen = [...finder.selected];
  function clear() {finder.clear();setPicked(undefined);setMenu(null);}
  useEffect(()=>{
    function escape(event: KeyboardEvent) {
      if (event.key==='Escape' && !event.defaultPrevented && !document.querySelector('.pop,.scrim,.paper-rename')) {setPicked(undefined);}
    }
    document.addEventListener('keydown',escape);
    return ()=>document.removeEventListener('keydown',escape);
  },[]);
  function changeYears(next?:Years, withUnknown = include) {
    finder.clear();
    setPicked(undefined);
    showDate(undefined);
    update({year_from:next?.from.toString(), year_to:next?.to.toString(),
      include_unknown:next && !withUnknown ? 'false' : undefined, focus:undefined, sel:undefined});
  }
  const menuId = menu?.id;
  const singleId = chosen.length === 1 ? chosen[0] : undefined;
  const eventRef = useRef(finder.row);
  useLayoutEffect(() => {
    eventRef.current = id => {
      const row = finder.row(id);
      return {...row, onKeyDown(e) {
        if (e.defaultPrevented || e.currentTarget!==e.target && isElement(e.target) && e.target.closest('button,input,a')) {return;}
        const mod = e.metaKey || e.ctrlKey;
        if (mod && (e.code === 'KeyO' || e.key === 'ArrowDown' || e.key === 'Enter')) {
          e.preventDefault();
          open(id);
          return;
        }
        if (e.key === 'Escape') {setPicked(undefined);}
        row.onKeyDown?.(e);
        if (!e.shiftKey && ['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) {
          const next = document.activeElement?.getAttribute('data-row');
          if (next && index.has(next)) {setPicked(next);}
        }
      }};
    };
  });
  function action(fn: () => void) {
    setMenu(null);
    fn();
  }
  const visible = !chosen.length && selected;
  const editing = date && index.get(date.id);
  const rows = items.map(item => <Row key={item.id} item={item} finder={eventRef} shelf={shelf}
    picked={chosen.length ? finder.selected.has(item.id) : picked === item.id}/>);
  return <>
    <Bar folder={folder} up={folder && (() => update({f:undefined,focus:undefined,sel:undefined}))} count={count} ready={p.f || filtered ? undefined : stats?.ready}/>
    <div className="mt50w" data-view={shelf ? 'shelf' : 'list'} data-pane={visible ? '1' : ''}
      onDragStart={e => {
        if (finder.isPending()) {
          e.preventDefault();
          drag([]);
          report('Wait for the selection to finish.');
          return;
        }
        if (!isElement(e.target)) {return;}
        const id = e.target.closest<HTMLElement>('[data-row]')?.dataset.row;
        if (!id) {return;}
        const items = finder.selected.has(id) ? chosen : [id];
        withMaterials(items,drag);
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData(dragType, String(items.length));
      }} onDragEnd={() => drag([])}>
      <div className="pg" onClick={e => {
        if (!isElement(e.target)) {return;}
        if (e.target.closest('button,input,[data-row],.m50s__it')) {return;}
        finder.clear();
        setPicked(undefined);
      }}>
        <div className="pg-in m50pg">
          {(shelf || visible) && <HalftoneSymbol cover/>}
          {!!busyCount && (!query.status || query.status==='processing') && <Processing total={busyCount} scope={scope}
            showAll={()=>update({st:'processing',focus:undefined,sel:undefined})}/>}
          <Pending folderId={p.f}/>
          <div className="m50t">
            <YearFilter value={range} change={changeYears}/>
            <Picker label="Kind" selected={kind[0]} caption={kind[1]}
              onPick={id => update({mk: id === 'all' ? undefined : id, focus: undefined, sel: undefined})}/>
            <span className="sp"/>
            {range && <label className="m54-years">
              <button type="button" className="switch" role="switch" aria-checked={include}
                aria-label="Include materials without a date" onClick={() => changeYears(range,!include)}/>
              Include {unknown ?? '…'} without a date
            </label>}
            <Picker label="Sort" selected={sort[0]} caption={sort[1]} onPick={ms => update({ms})}/>
            <div className="seg m50t__v" role="group" aria-label="View">
              <button type="button" data-act="m50-view" data-v="list" aria-pressed={!shelf} aria-label="List" data-tip="List" onClick={() => update({mv: undefined})}><Icon name="list"/></button>
              <button type="button" data-act="m50-view" data-v="shelf" aria-pressed={shelf} aria-label="Shelf" data-tip="Shelf" onClick={() => update({mv: 'shelf'})}><Icon name="layout-grid"/></button>
            </div>
          </div>
          {range && include && <UndatedMaterials/>}
          {counts.error && <p role="alert" className="t-meta">Couldn’t count materials without a date.{' '}
            <button type="button" className="lnk" onClick={counts.reload}>Try again</button></p>}
          <div id="mt-table" hidden={shelf} onClick={event=>{
            if (!isElement(event.target)) {return;}
            const anchor = event.target.closest<HTMLButtonElement>('.mt-date button.d');
            const id = anchor?.closest<HTMLElement>('tr[data-id]')?.dataset.id;
            if (anchor && id) {showDate(date?.anchor === anchor ? undefined : {anchor,id});}
          }}>
            {!shelf && !!items.length && <div className="mt-table-wrap"><table className="tbl mt-table">
              <thead><tr><th>{label('Material','Материал')}</th><th>{label('Size','Размер')}</th>
                <th>{label('Date','Дата')}</th><th className="num">{label('Wiki','Вики')}</th></tr></thead>
              <tbody>{rows}</tbody>
            </table></div>}
          </div>
          {shelf && !loading && <Shelf>{rows}</Shelf>}
          {!items.length && !failed && !loading && <div className="empty">
            <h3>{filtered?'No materials found':p.f?'This folder is empty':'Your library is empty'}</h3>
            {filtered ? <>
              <button type="button" className="lnk" onClick={()=>update({q:undefined,mk:undefined,st:undefined,
                year_from:undefined,year_to:undefined,include_unknown:undefined,focus:undefined,sel:undefined})}>{label('Clear filters','Сбросить фильтры')}</button>
              {q && <button type="button" className="lnk" onClick={()=>setPalette(true)}>{label('Search text in all materials','Искать в тексте всех материалов')}</button>}
            </> : <p>Use Add material or drop files here.</p>}
          </div>}
          {footer}
        </div>
      </div>
      <aside key={visible ? visible.id : ''} className="m50p" aria-label="Selected material" aria-live="polite">
        {visible && <Inspector item={visible} onOpen={() => open(visible.id)}/>}
      </aside>
    </div>
    {palette && <Suspense fallback={<AnimalLoader size="panel"/>}><Palette initialQuery={q} onClose={closeSearch}/></Suspense>}
    {date && editing && !shelf && <PublicationPopover anchor={date.anchor} materialId={editing.id}
      title={editing.title} createdAt={editing.created_at} onClose={()=>showDate(undefined)}/>}
    {menu && menuId && !menu.folderMenu && <Popover anchor={menu.anchor} role="menu" onClose={() => setMenu(null)}>
      <button type="button" className="mi" onClick={() => action(() => open(menuId))}>Open</button>
      {chosen.length === 1 && <button type="button" className="mi" onClick={() => action(() => rename(menuId))}>Rename</button>}
      <button type="button" className="mi" onClick={() => action(() => copy(chosen))}>Copy</button>
      <button type="button" className="mi" onClick={() => action(() => move(chosen))}>Move to folder…</button>
      <button type="button" className="mi danger" onClick={() => action(() => remove(chosen))}>Remove…</button>
    </Popover>}
    <SelectionBar count={chosen.length} onClose={clear}>
      {singleId && <button type="button" className="btn ghost sm" onClick={() => rename(singleId)}>Rename</button>}
      <button type="button" className="btn ghost sm" onClick={() => move(chosen)}>Move</button>
      <button type="button" className="btn ghost sm" onClick={() => copy(chosen)}>Copy</button>
      <button type="button" className="btn ghost sm" onClick={() => remove(chosen)}>Remove</button>
    </SelectionBar>
  </>;
}

export default function Materials() {
  const {p} = useRoute();
  const [search, setSearch] = useState({source: p.q, value: p.q ?? ''});
  if (search.source !== p.q) {setSearch({source: p.q, value: p.q ?? ''});}
  const query = search.value;
  const q = useDelayed(query.trim());
  const folders = useFolders();
  const folder = useFolder(p.f, folders.items);
  const stats = useData('materials:paper:stats', () => get<Stats>(catalog + '/stats'));
  const [menu, setMenu] = useState<Menu | null>(null);
  const [edit, setEdit] = useState<Edit | null>(null);
  const drag = useRef<Array<Named>>([]);
  const [counts,setCounts]=useState<Counts>();
  useEffect(() => {
    function keyboard(e: KeyboardEvent) {
      if (!e.defaultPrevented && (e.metaKey || e.ctrlKey) && e.shiftKey && e.code === 'KeyN'
          && !document.querySelector('.scrim,.pop,.paper-rename')) {
        e.preventDefault();
        setEdit({op: 'create'});
      }
    }
    window.addEventListener('keydown', keyboard);
    return () => window.removeEventListener('keydown', keyboard);
  }, []);
  const update: Change = edits => {
    if ('q' in edits) {setSearch({source:edits.q,value:edits.q??''});}
    go('materials', {...p, q: query || undefined, ...edits});
  };
  function showFolder(e: MouseEvent<HTMLElement>, row?: KbFolder) {
    e.preventDefault();
    e.stopPropagation();
    setMenu({anchor: e.currentTarget, folder: row, folderMenu: true});
  }
  function editFolder(action: Edit) {
    setMenu(null);
    setEdit(action);
  }
  function navigate(edits: Record<string, string | undefined>) {
    update({m: undefined, seg: undefined, t: undefined, focus: undefined, sel: undefined, ...edits});
  }
  return <>
    <Side>
      <label className="field sd-search"><Icon name="search"/><input type="search" placeholder={label('Title, author or source','Название, автор или источник')}
        aria-label={label('Search materials','Поиск материалов')} maxLength={255} value={query} onChange={e => {
          setSearch({source: p.q, value: e.target.value});
          if (p.m) {navigate({q: e.target.value});}
        }}/></label>
      <div className="sd-list" aria-busy={folders.loading}>
        <div className="sd-group" onContextMenu={e => showFolder(e)}>Folders
          <button type="button" className="ib sm" aria-label="New folder" onClick={()=>editFolder({op:'create'})}><Icon name="folder-plus"/></button>
        </div>
        <button type="button" className="sd-row" data-act="mt-folder" data-id="all" aria-current={!p.f ? 'true' : undefined}
          onClick={() => navigate({f: undefined,st:undefined})}><Icon name="library"/><span className="t">All</span><span className="n">{stats.data?.total}</span></button>
        {folders.items.map(row => <button type="button" key={row.id} className="sd-row" data-act="mt-folder" data-id={row.id}
          aria-current={p.f === row.id ? 'true' : undefined} onClick={() => navigate({f: row.id})}
          onContextMenu={e => showFolder(e, row)} onKeyDown={e => {
            if (row.system) {return;}
            if (e.key === 'F2' || e.key === 'Enter' && !e.metaKey && !e.ctrlKey) {
              e.preventDefault();
              editFolder({op: 'rename-folder', folder: row});
            } else if ((e.metaKey || e.ctrlKey) && e.key === 'Backspace' && !row.material_count) {
              e.preventDefault();
              editFolder({op: 'delete-folder', folder: row});
            }
          }}
          onDragOver={e => {
            if (!drag.current.length || !e.dataTransfer.types.includes(dragType)) {return;}
            e.preventDefault();
            e.dataTransfer.dropEffect = 'move';
          }}
          onDrop={e => {
            if (!drag.current.length || !e.dataTransfer.types.includes(dragType)) {return;}
            e.preventDefault();
            const [first]=drag.current;
            if (first && drag.current.length===1) {
              void modifyOne(first,{folder_id:row.id}).then(()=>toast('Moved to «'+row.name+'»')).catch(report);
            } else {
              setEdit({op:'move',materials:drag.current,destination:{id:row.id,title:row.name}});
            }
            drag.current = [];
          }}>
          <Icon name="folder-open"/><span className="t">{row.name}</span><span className="n">{row.material_count}</span>
        </button>)}
        {!folders.loading && folders.footer}
        <div className="sd-group">Status</div>
        {statuses.filter(([id])=>!counts || !!counts[id] || p.st===id || id==='processing' || id==='failed').map(([id, label, icon]) => <button type="button" key={id} className="sd-row" data-act="mt-status" data-id={id}
          aria-current={p.st === id ? 'true' : undefined} onClick={() => navigate({st: p.st === id ? undefined : id})}>
          <Icon name={icon}/><span className="t">{label}</span><span className="n">{p.m ? null : counts ? counts[id]??0 : undefined}</span>
        </button>)}
      </div>
    </Side>
    {p.m && <Bar up={() => navigate({})} count={stats.data?.total} ready={stats.data?.ready}/>}
    {p.m ? <Suspense fallback={<AnimalLoader size="page" label="Loading material…"/>}><Reader key={p.m} kind="material" id={p.m} seg={p.seg} onClose={() => navigate({})}/></Suspense>
      : <Browser key={JSON.stringify([q,p.f,p.st,p.mk,p.ms,p.focus,p.sel])} q={q} stats={stats.data}
        folder={folder} onCounts={setCounts} menu={menu} setMenu={setMenu} drag={rows => {drag.current = rows;}} update={update} edit={setEdit}/>}
    {menu?.folderMenu && <Popover anchor={menu.anchor} role="menu" onClose={() => setMenu(null)}>
      <button type="button" className="mi" onClick={() => editFolder({op: 'create'})}>New folder</button>
      {menu.folder && !menu.folder.system && <>
        <button type="button" className="mi" onClick={() => editFolder({op: 'rename-folder', folder: menu.folder})}>Rename</button>
        <button type="button" className="mi danger" disabled={!!menu.folder.material_count} aria-disabled={!!menu.folder.material_count}
          onClick={() => editFolder({op: 'delete-folder', folder: menu.folder})}>Remove…</button>
      </>}
    </Popover>}
    {edit && <EditDialog action={edit} onClose={() => setEdit(null)} onDone={() => {
      if (edit.op === 'delete-folder' && edit.folder?.id === p.f) {navigate({f: undefined});}
      setEdit(null);
    }}/>}
  </>;
}
