import { Dropdown } from '../paper/Dropdown';
import type { SelectHTMLAttributes } from 'react';
import type { KbFolder } from '../../api/kb/types.gen';
import { useLoad } from '../document/useLoad';
import { useLibrary, useServices } from '../state/context';
import { PAGE_SIZE, useCursorPage } from '../ui/cursorPage';

export const folderRank = (f: KbFolder) => f.id === 'fld-inbox' ? 0 : f.id === 'fld-explore' ? 1 : f.system ? 2 : 3;

/** Small libraries reuse the shared first page. Large choosers page independently of the sidebar. */
export function useFolderDirectory(enabled = true, userOnly = false, query = '') {
  const { client } = useServices();
  const first = useLibrary((s) => s.folders);
  const large = useLibrary((s) => s.folderTotal > PAGE_SIZE);
  const revision = useLibrary((s) => s.revision);
  const root = useLibrary((s) => s.library?.root);
  const page = useCursorPage(JSON.stringify([root, userOnly, query]), revision, enabled && large,
    (cursor, limit) => client.folders({ ...cursor, q: query || undefined, limit, user_only: userOnly }),
    (f) => ({ after_key: f.name, after_id: f.id, after_rank: folderRank(f) }));
  return large ? page : { ...page, rows: first.filter((f) => (!userOnly || !f.system) && (!query || f.name.toLowerCase().includes(query.toLowerCase()))), hasNext: false, number: 1 };
}

export function useFolderById(id?: string | null) {
  const { client } = useServices();
  const first = useLibrary((s) => s.folders.find((f) => f.id === id));
  const root = useLibrary((s) => s.library?.root);
  const revision = useLibrary((s) => s.revision);
  const key = id && !first ? JSON.stringify([root, id, revision]) : null;
  const { state } = useLoad(key, async () => id ? (await client.folders({ id, limit: 1 }))[0] : undefined);
  return first ?? (key && state.value?.id === id ? state.value : undefined);
}

/** Navigation inside a native selector changes the option window, never the chosen folder. */
export function FolderSelect({ value, onValue, userOnly = false, initialLabel, finalOption, ...attrs }:
  Omit<SelectHTMLAttributes<HTMLSelectElement>, 'value' | 'onChange'> & {
    value: string; onValue: (id: string) => void; userOnly?: boolean; initialLabel?: string; finalOption?: React.ReactNode;
  }) {
  const page = useFolderDirectory(true, userOnly);
  const selected = useFolderById(value);
  return <select {...attrs} value={value} onChange={(e) => {
    const id = e.target.value;
    if (id === '__folder_prev') { page.previous(); }
    else if (id === '__folder_next') { page.next(); }
    else if (id === '__folder_retry') { page.reload(); }
    else { onValue(id); }
  }}>
    {initialLabel && <option value="">{initialLabel}</option>}
    {selected && !page.rows.some((f) => f.id === selected.id) && <option value={selected.id}>{selected.name}</option>}
    {page.number > 1 && <option value="__folder_prev">← Previous folders</option>}
    {page.rows.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
    {page.hasNext && <option value="__folder_next" disabled={page.loading}>Next folders →</option>}
    {page.error && <option value="__folder_retry">Couldn’t load folders. Try again</option>}
    {finalOption}
  </select>;
}

export function FolderDropdown({ label, value, onValue, create }: {
  label: string; value: string; onValue: (id: string) => void; create?: boolean;
}) {
  const page = useFolderDirectory();
  const selected = useFolderById(value);
  const options = page.rows.map(f => ({ value: f.id, label: f.name }));
  if (selected && !options.some(o => o.value === selected.id)) { options.unshift({ value: selected.id, label: selected.name }); }
  if (page.number > 1) { options.unshift({ value: '__folder_prev', label: '← Previous folders' }); }
  if (page.hasNext) { options.push({ value: '__folder_next', label: 'Next folders →' }); }
  if (page.error) { options.push({ value: '__folder_retry', label: 'Couldn’t load folders. Try again' }); }
  if (create) { options.push({ value: '__new', label: 'New folder…' }); }
  return <Dropdown label={label} value={value} options={options} onChange={id => {
    if (id === '__folder_prev') { page.previous(); }
    else if (id === '__folder_next') { page.next(); }
    else if (id === '__folder_retry') { page.reload(); }
    else { onValue(id); }
  }} />;
}
