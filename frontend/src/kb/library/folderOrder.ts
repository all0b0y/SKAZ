import type { KbFolder } from '../../api/kb/types.gen';

const rank = (folder: KbFolder) => folder.id === 'fld-inbox' ? 0 : folder.id === 'fld-explore' ? 1 : folder.system ? 2 : 3;

export function orderedFolders(folders: ReadonlyArray<KbFolder>): Array<KbFolder> {
  return [...folders].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
}
