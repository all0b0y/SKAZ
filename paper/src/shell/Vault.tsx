import { useState } from 'react';
import { get, go, Icon, Popover, setLook, useData, useLook } from '../core';
import type { KbLibrary } from '../types';
import { Butterfly } from './Mark';
import { isMac, keys } from './keys';

/** The library the app has open, and what belongs to the whole app rather than to a section. */
export function Vault({ ready, open }: { ready: boolean; open: boolean }) {
  const { theme } = useLook();
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const { data } = useData(ready ? 'library' : null, () => get<KbLibrary>('/kb/library'), true);
  const name = data?.root?.split(/[\\/]/).filter(Boolean).at(-1) ?? 'Library';
  if (anchor && !open) {setAnchor(null);}
  function act(action: () => void) {
    setAnchor(null);
    action();
  }
  const item = (icon: string, label: string, action: () => void, hint?: string, rail?: string) =>
    <button type="button" role="menuitem" className="mi" data-rail={rail} onClick={() => act(action)}>
      <Icon name={icon}/><span className="t">{label}</span>{hint && <kbd aria-hidden="true">{hint}</kbd>}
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
      {item('settings', 'Settings', () => go('settings'), keys(','), 'settings')}
      {item('palette', 'Appearance', () => go('settings', { tab: 'look' }))}
      {item('hard-drive', 'Storage', () => go('settings', { tab: 'storage' }))}
      <div className="hr"/>
      {item(next === 'dark' ? 'moon' : 'sun', next === 'dark' ? 'Dark theme' : 'Light theme', () => setLook({ theme: next }))}
      {item('folder', 'Open another library…', () => go('settings', { tab: 'storage', row: 'lib-folder' }))}
    </Popover>}
  </>;
}
