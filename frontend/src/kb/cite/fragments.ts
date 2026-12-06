import { useEffect, useState } from 'react';
import type { KbClient } from '../api/client';
import { useServices } from '../state/context';

/** How much of a cited fragment a source popup shows when the answer gave no exact words. */
export const EXCERPT_CHARS = 300;

// A source preview needs the few surrounding fragments. Nearby and repeated previews share text.
interface CitedFragment { text: string; context?: string }
const cache = new WeakMap<KbClient, Map<string, Promise<CitedFragment | undefined>>>();
function fragmentText(client: KbClient, materialId: string, seg: number) {
  let texts = cache.get(client);
  if (!texts) { texts = new Map(); cache.set(client, texts); }
  const key = JSON.stringify([materialId, seg]);
  const existing = texts.get(key);
  if (existing) { return existing; }
  const entries = texts;
  const pending = client.call('GET /kb/materials/{material_id}/passage', { path: { material_id: materialId }, query: { seg } })
    .then(passage => {
      let selected: CitedFragment | undefined;
      passage.fragments.forEach((f, index) => {
        const adjacent = passage.fragments[index + 1] ?? passage.fragments[index - 1];
        const value = { text: f.text, context: adjacent?.text };
        entries.set(JSON.stringify([materialId, f.seg]), Promise.resolve(value));
        if (f.seg === seg) { selected = value; }
      });
      return selected;
    });
  entries.set(key, pending);
  pending.catch(() => entries.delete(key));
  return pending;
}

/** Fragment texts by material, read once per client (one request per material, shared by every popup). */
const materialCache = new WeakMap<KbClient, Map<string, Promise<Map<number, string>>>>();

function fragmentsOf(client: KbClient, materialId: string): Promise<Map<number, string>> {
  let byMaterial = materialCache.get(client);
  if (!byMaterial) { byMaterial = new Map(); materialCache.set(client, byMaterial); }
  let pending = byMaterial.get(materialId);
  if (!pending) {
    pending = client.call('GET /kb/materials/{material_id}', { path: { material_id: materialId } })
      .then((m) => new Map(m.fragments.map((f) => [f.seg, f.text])));
    // A failed read is not remembered: the next popup tries again.
    pending.catch(() => byMaterial.delete(materialId));
    byMaterial.set(materialId, pending);
  }
  return pending;
}

/** The start of a fragment, cut at a word boundary near `max` characters. */
export function excerpt(text: string, max = EXCERPT_CHARS): string {
  const flat = text.replaceAll(/\s+/g, ' ').trim();
  if (flat.length <= max) {
    return flat;
  }
  const cut = flat.slice(0, max);
  const space = cut.lastIndexOf(' ');
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,.;:—-]+$/, '')}…`;
}

export type FragmentText = { state: 'loading' } | ({ state: 'ready' } & CitedFragment) | { state: 'missing' };

/** The cited fragment's text, loaded only while `enabled` (the popup is open). */
export function useFragmentText(materialId: string, seg: number, enabled: boolean, bounded = false): FragmentText {
  const { client } = useServices();
  const key = JSON.stringify([materialId, seg, bounded]);
  const [loaded, setLoaded] = useState<{ key: string; value: FragmentText }>();
  useEffect(() => {
    if (!enabled) {
      return undefined;
    }
    let live = true;
    const request = bounded ? fragmentText(client, materialId, seg) : fragmentsOf(client, materialId).then(texts => {
      const text = texts.get(seg);
      return text ? { text: excerpt(text) } : undefined;
    });
    request.then((fragment) => {
      if (!live) {
        return;
      }
      setLoaded({ key, value: fragment?.text ? { state: 'ready', ...fragment } : { state: 'missing' } });
    }, () => { if (live) { setLoaded({ key, value: { state: 'missing' } }); } });
    return () => { live = false; };
  }, [client, materialId, seg, enabled, bounded, key]);
  return loaded?.key === key ? loaded.value : { state: 'loading' };
}
