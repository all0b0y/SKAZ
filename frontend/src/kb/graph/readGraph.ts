import type { KbGraph } from '../../api/kb/types.gen';
import type { KbClient } from '../api/client';

// Reuse the same, unfiltered graph when a user follows a node into its concept page.
const recent = new WeakMap<KbClient, { revision: number; time: number; result: Promise<KbGraph> }>();
export function readGraph(client: KbClient, revision: number, folderId = '', reuse = false): Promise<KbGraph> {
  const prior = recent.get(client);
  if (!folderId && reuse && prior?.revision === revision && Date.now() - prior.time < 30_000) { return prior.result; }
  const result = client.call('GET /kb/graph', { query: folderId ? { folder_id: folderId } : {} });
  if (!folderId) {
    recent.set(client, { revision, time: Date.now(), result });
    result.catch(() => { if (recent.get(client)?.result === result) { recent.delete(client); } });
  }
  return result;
}
