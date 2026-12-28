import { useState } from 'react';
import { api, Dialog, get, go, Icon, Popover, report, setLook, useData, useLook } from '../core';
import { AnimalLoader } from '../shared/AnimalLoader';
import { useLibrarySwitch } from '../shared/library';
import type { KbKnownLibraries, KbKnownLibrary, KbLibrary } from '../types';
import { Butterfly } from './Mark';
import { isMac, keys } from './keys';
import { openAnother, stayHere } from './switching';

/** The library the app has open, the others opened before, and what belongs to the whole app. */
export function Vault({ ready, open }: { ready: boolean; open: boolean }) {
  const { theme } = useLook();
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const [folder, setFolder] = useState<string>();
  const moving = useLibrarySwitch();
  const { data } = useData(ready ? 'library' : null, () => get<KbLibrary>('/kb/library'), true);
  const { data: known } = useData(ready && anchor ? 'library:known' : null, () => get<KbKnownLibraries>('/kb/library/known'));
  const name = moving?.opening ? moving.name : data?.name ?? 'Library';
  if (anchor && !open) {setAnchor(null);}
  function act(action: () => void) {
    setAnchor(null);
    action();
  }
  async function choose() {
    const path = await api.chooseStorageRoot?.();
    if (!path) {return;}
    // SKAZ keeps the library in its own folder inside the one the user chose. Both mean the same library.
    const same = known?.libraries.find(item => item.root === path || item.root.replace(/[\\/]SKAZ( Library)?$/, '') === path);
    if (!same) {setFolder(path);}
    else if (!same.current) {await openAnother(same.root, same.name);}
  }
  const item = (icon: string, label: string, action: () => void, hint?: string, rail?: string) =>
    <button type="button" role="menuitem" className="mi" data-rail={rail} onClick={() => act(action)}>
      <Icon name={icon}/><span className="t">{label}</span>{hint && <kbd aria-hidden="true">{hint}</kbd>}
    </button>;
  const library = ({ library_id, root, name: title, place, current, available }: KbKnownLibrary) =>
    <button type="button" role="menuitemradio" className="mi" key={library_id} title={root} aria-checked={current}
      aria-disabled={!available && !current} onClick={() => {
        if (current) {setAnchor(null);}
        else if (available) {act(() => void openAnother(root, title));}
      }}>
      <Icon name={current ? 'folder-open' : 'folder'}/>
      <span className="t">{title}<small>{available || current ? place : 'Not found in ' + place}</small></span>
      {current && <Icon name="check" className="ck"/>}
    </button>;
  const next = theme === 'dark' ? 'light' : 'dark';
  return <>
    <button type="button" className="sb-vault" disabled={!ready} aria-haspopup="menu" aria-expanded={!!anchor}
      title={data?.root ?? undefined} onClick={event => setAnchor(anchor ? null : event.currentTarget)}>
      <span className="sb-ava"><Butterfly/></span>
      <span className="t"><b>{name}</b><small>{isMac ? 'On this Mac' : 'On this computer'}</small></span>
      <Icon name="chevrons-up-down"/>
    </button>
    {anchor && <Popover anchor={anchor} side="top" role="menu" label="Library" className="sb-menu" onClose={() => setAnchor(null)}>
      {known && <div className="sb-libs">{known.libraries.map(library)}</div>}
      {item('folder-plus', 'Open another…', () => void choose().catch(report))}
      <div className="hr"/>
      {item('settings', 'Settings', () => go('settings'), keys(','), 'settings')}
      {item('palette', 'Appearance', () => go('settings', { tab: 'look' }))}
      {item('hard-drive', 'Storage', () => go('settings', { tab: 'storage' }))}
      <div className="hr"/>
      {item(next === 'dark' ? 'moon' : 'sun', next === 'dark' ? 'Dark theme' : 'Light theme', () => setLook({ theme: next }))}
    </Popover>}
    {folder && <Dialog title="Open another library?" onClose={() => setFolder(undefined)}>
      <p className="sb-path">SKAZ will open the library in {folder}, or make a new one there. Your files here stay where they are.</p>
      <div className="dialog__foot">
        <button type="button" className="btn ghost" onClick={() => setFolder(undefined)}>Cancel</button>
        <button type="button" className="btn fill" onClick={() => { setFolder(undefined); void openAnother(folder); }}>Open</button>
      </div>
    </Dialog>}
    {moving && !moving.opening && <Dialog title="SKAZ is still working here" onClose={stayHere}>
      <p>“{moving.name}” will open by itself as soon as this is done.</p>
      <ul className="sb-work" role="status">{moving.working.map(line => <li key={line}><AnimalLoader size="icon"/>{line}</li>)}</ul>
      <div className="dialog__foot"><button type="button" className="btn line" onClick={stayHere}>Stay here</button></div>
    </Dialog>}
  </>;
}
