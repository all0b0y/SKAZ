import { Select } from '../ui/Select';
import type { SelectOption } from '../ui/Select';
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
  const { state } = useLoad(key, async () => (await client.folders({ id: id!, limit: 1 }))[0]);
  return first ?? (key && state.value?.id === id ? state.value : undefined);
}

/** Navigation pages the available folders while preserving the current selection. */
export function FolderSelect({ value, onValue, userOnly = false, initialLabel, finalOption, ...attrs }: {
  value: string; onValue: (id: string) => void; userOnly?: boolean; initialLabel?: string;
  finalOption?: SelectOption; id?: string; 'aria-label'?: string; 'aria-labelledby'?: string;
}) {
  const page = useFolderDirectory(true, userOnly);
  const selected = useFolderById(value);
  const options: Array<SelectOption> = [];
  if (initialLabel) { options.push({ value: '', label: initialLabel }); }
  if (selected && !page.rows.some(f => f.id === selected.id)) { options.push({ value: selected.id, label: selected.name }); }
  if (page.number > 1) { options.push({ value: '__folder_prev', label: '← Previous folders', action: true }); }
  options.push(...page.rows.map(f => ({ value: f.id, label: f.name })));
  if (page.hasNext) { options.push({ value: '__folder_next', label: 'Next folders →', disabled: page.loading, action: true }); }
  if (page.error) { options.push({ value: '__folder_retry', label: 'Couldn’t load folders. Try again', action: true }); }
  if (finalOption) { options.push(finalOption); }
  return <Select id={attrs.id} aria-labelledby={attrs['aria-labelledby']} label={attrs['aria-label'] ?? 'Folder'} value={value} options={options} onValue={id => {
    if (id === '__folder_prev') { page.previous(); }
    else if (id === '__folder_next') { page.next(); }
    else if (id === '__folder_retry') { page.reload(); }
    else { onValue(id); }
  }} />;
}
