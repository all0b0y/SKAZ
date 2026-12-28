import type { KbClipCreate, KbClipPatch } from '../../api/kb/types.gen';
import type { KbClient } from './client';

export function clipApi(client: KbClient, material_id: string) {
  const path = { material_id };
  return {
    list: () => client.call('GET /kb/materials/{material_id}/clips', { path }),
    save: (body: KbClipCreate) => client.call('POST /kb/materials/{material_id}/clips', { path, body }),
    edit: (clip_id: string, body: KbClipPatch) => client.call('PATCH /kb/materials/{material_id}/clips/{clip_id}', {
      path: { ...path, clip_id }, body,
    }),
    remove: (clip_id: string) => client.call('DELETE /kb/materials/{material_id}/clips/{clip_id}', {
      path: { ...path, clip_id },
    }),
  };
}
