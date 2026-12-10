import type { KbArea } from '../../api/kb/types.gen';
import type { AreasClient } from '../api/areas';

export interface TopicOption { area: KbArea; path: string; ancestors: Array<string> }
export const ownTopics = (areas: ReadonlyArray<KbArea>) => areas.filter((area) => area.level === 'custom' && !area.hidden);

/** GET map reads stored state only. Traverse all advertised children, including empty named topics. */
export async function loadTopicOptions(client: Pick<AreasClient, 'map'>): Promise<Array<TopicOption>> {
  const options: Array<TopicOption> = [];
  const seen = new Set<string>();
  const queue: Array<{ parentId: string | null; names: Array<string>; ancestors: Array<string> }> = [{ parentId: null, names: [], ancestors: [] }];
  while (queue.length) {
    const branch = queue.shift();
    if (!branch) { break; }
    const map = await client.map(branch.parentId ? { parent_id: branch.parentId } : {});
    for (const area of ownTopics(map.areas)) {
      if (seen.has(area.id)) { continue; }
      seen.add(area.id);
      const names = [...branch.names, area.name];
      options.push({ area, path: names.join(' › '), ancestors: branch.ancestors });
      if (area.has_children) { queue.push({ parentId: area.id, names, ancestors: [...branch.ancestors, area.id] }); }
    }
  }
  return options;
}
