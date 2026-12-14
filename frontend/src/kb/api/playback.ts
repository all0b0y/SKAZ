import type { KbClient } from './client';

export function getPlayback(client: KbClient, material_id: string) {
  return client.call('GET /kb/materials/{material_id}/playback', { path: { material_id } });
}

export function locateMedia(client: KbClient, material_id: string, path: string) {
  return client.call('PUT /kb/materials/{material_id}/file', { path: { material_id }, body: { path } });
}
