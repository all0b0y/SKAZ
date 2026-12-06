import { useEffect, useState } from 'react';

import { useServices } from '../state/context';

/** How much of a cited fragment a source popup shows when the answer gave no exact words. */
export const EXCERPT_CHARS = 300;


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

export type FragmentText = { state: 'loading' } | { state: 'ready'; text: string } | { state: 'missing' };

/** The cited fragment's text, loaded only while `enabled` (the popup is open). */
export function useFragmentText(materialId: string, seg: number, enabled: boolean): FragmentText {
  const { client } = useServices();
  const [value, setValue] = useState<FragmentText>({ state: 'loading' });
  useEffect(() => {
    if (!enabled) {
      return undefined;
    }
    let live = true;
    setValue({ state: 'loading' });
    client.call('GET /kb/materials/{material_id}/passage', { path: { material_id: materialId }, query: { seg } }).then((passage) => {
      if (!live) {
        return;
      }
      const text = passage.fragments.find((row) => row.seg === seg)?.text;
      setValue(text ? { state: 'ready', text: excerpt(text) } : { state: 'missing' });
    }, () => { if (live) { setValue({ state: 'missing' }); } });
    return () => { live = false; };
  }, [client, materialId, seg, enabled]);
  return value;
}
