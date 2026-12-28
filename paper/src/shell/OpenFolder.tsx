import { lazy, Suspense, useState } from 'react';
import { get, go, Icon, Popover, useData } from '../core';
import { catalog, kindOf, sizeOf, useFolder, useFolders } from '../materials/catalog';
import type { Material, Page } from '../materials/catalog';
import { LoadingOverlay } from '../shared/AnimalLoader';
import { libraryKey } from '../shared/library';

const EditDialog = lazy(() => import('../materials/Controls').then(module => ({ default: module.EditDialog })));
const storageKey = 'paper.openFolder';
const SHOWN = 3;

const kept = new Map<string, string>();
let folded = false;
/** Only a folder's id is stored, for each library its own. Without it, the first one with materials is open. */
function remembered() {
  const key = libraryKey(storageKey);
  try {return kept.get(key) ?? localStorage.getItem(key) ?? undefined;}
  catch {return kept.get(key);}
}

/** The folder the user works in: its newest materials, and a chat that reads only them. */
export function OpenFolder() {
  const [chosen, choose] = useState(remembered);
  const [open, setOpen] = useState(!folded);
  const [menu, setMenu] = useState<HTMLElement | null>(null);
  const [creating, create] = useState(false);
  const folders = useFolders('', 'folders:sidebar:');
  const picked = useFolder(chosen, folders.items);
  const folder = picked ?? folders.items.find(row => !row.system && row.material_count)
    ?? folders.items.find(row => row.material_count);
  const { data } = useData(folder ? 'materials:paper:open:' + folder.id : null,
    () => get<Page<Material>>(catalog, { folder_id: folder?.id, limit: SHOWN }));
  if (!folder) {return null;}

  function pick(id: string) {
    const key = libraryKey(storageKey);
    kept.set(key, id);
    setMenu(null);
    choose(id);
    try {localStorage.setItem(key, id);} catch { /* Kept for this window. */ }
  }
  return <section className="sb-folder" aria-label="Open folder">
    <div className="sd-group">Open folder
      <button type="button" className="ib" aria-label="Choose folder" title="Choose folder" aria-haspopup="menu" aria-expanded={!!menu}
        onClick={event => setMenu(menu ? null : event.currentTarget)}><Icon name="ellipsis"/></button>
    </div>
    <button type="button" className="sd-row sb-fold-row" aria-expanded={open} onClick={() => { folded = open; setOpen(!open); }}>
      <Icon name="folder-open"/><span className="t">{folder.name}</span><Icon name="chevron-down" className="chev"/>
    </button>
    <div className="sb-tree"><div><ul>
      {data?.items.slice(0, SHOWN).map(row => <li key={row.id}>
        <button type="button" className="sd-row" data-material={row.id} title={row.title} onClick={() => go('materials', { m: row.id, f: folder.id })}>
          <Icon name={kindOf(row)[0]}/><span className="t">{row.title}</span>{!!(row.duration || row.pages) && <span className="n">{sizeOf(row)}</span>}
        </button>
      </li>)}
      <li><button type="button" className="sd-row" onClick={() => go('chats', { f: folder.id, title: folder.name })}>
        <Icon name="sparkles"/><span className="t">Ask this folder</span>
      </button></li>
    </ul></div></div>
    {menu && <Popover anchor={menu} role="menu" label="Folders" className="sb-folders" onClose={() => setMenu(null)}>
      {folders.items.map(row => <button type="button" role="menuitemradio" className="mi" key={row.id} aria-checked={row.id === folder.id}
        onClick={() => pick(row.id)}>
        <Icon name={row.id === folder.id ? 'folder-open' : 'folder'}/><span className="t">{row.name}</span><span className="n">{row.material_count}</span>
      </button>)}
      {folders.footer}
      <div className="hr"/>
      <button type="button" role="menuitem" className="mi" onClick={() => { setMenu(null); create(true); }}>
        <Icon name="folder-plus"/><span className="t">New folder…</span></button>
    </Popover>}
    {creating && <Suspense fallback={<LoadingOverlay/>}>
      <EditDialog action={{ op: 'create' }} onClose={() => create(false)} onDone={() => create(false)}/>
    </Suspense>}
  </section>;
}
