import type { KbEndpoints, KbMaterialSummary } from '../../api/kb/types.gen';
import type { KbClient } from '../api/client';
import type { CatalogStatus } from '../state/library';

export function matchesCatalogStatus(status: CatalogStatus, m: KbMaterialSummary): boolean {
  switch (status) {
    case 'all': return true;
    case 'failed': return m.status === 'failed';
    case 'attention': return m.status === 'ready' && (m.wiki_state === 'failed' || m.wiki_state === 'paused' || m.fragment_count === 0);
    case 'processing': return m.status === 'processing' || m.status === 'recording'
      || m.wiki_state === 'processing' || m.wiki_state === 'queued';
  }
}

/** The service pages by date or title. Keep that order, including when matching rows are sparse. */
export async function catalogPage(client: KbClient, status: CatalogStatus, search: string, active: () => boolean,
  query: Partial<KbEndpoints['GET /kb/materials']['query']> & { limit: number }): Promise<Array<KbMaterialSummary>> {
  if (status === 'all' && !search) { return client.materialPage(query); }
  const found: Array<KbMaterialSummary> = [];
  let request = query;
  while (found.length < query.limit && active()) {
    const batch = await client.materialPage(request);
    found.push(...batch.filter((item) => matchesCatalogStatus(status, item) && item.title.toLocaleLowerCase().includes(search)));
    const last = batch.at(-1);
    if (batch.length < query.limit || !last || last.id === request.after_id) { break; }
    request = { ...query, after_id: last.id, after_key: query.order === 'name' ? last.title : last.created_at };
  }
  return found.slice(0, query.limit);
}
