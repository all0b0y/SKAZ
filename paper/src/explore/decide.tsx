import { useCallback, useState } from 'react';
import type { ReactNode } from 'react';
import { go, Icon, invalidate, report, send, toast } from '../core';
import { AnimalLoader } from '../shared/AnimalLoader';
import type { KbFinding, KbFindingImported } from '../types';
import type { Allow } from './consent';
import { refreshTopics } from './topics';

export const findingPath = (f: KbFinding) => '/kb/explore/findings/' + encodeURIComponent(f.id);
export const isAdded = (f: KbFinding) => !!f.material_id || f.state === 'materials';
export const isAside = (f: KbFinding) => f.state === 'dismissed';
export const isOpen = (f: KbFinding) => !isAdded(f) && !isAside(f);

/** What the user can do with a paper of a topic. Every change can be taken back or opened. */
export function useDecide(allow: Allow) {
  const [busy, set] = useState<ReadonlySet<string>>(new Set());
  const during = useCallback(async (item: KbFinding, work: () => Promise<void>) => {
    set(before => new Set(before).add(item.work.id));
    try { await work(); refreshTopics(); }
    catch (error) { report(error); }
    finally { set(before => new Set([...before].filter(id => id !== item.work.id))); }
  }, []);
  const restore = useCallback((item: KbFinding) => during(item, async () => { await send('POST', findingPath(item) + '/restore'); }), [during]);
  const skip = useCallback((item: KbFinding) => during(item, async () => {
    await send('POST', findingPath(item) + '/dismiss');
    toast('Set aside. It won’t come back.', 'info', { label: 'Undo', onClick: () => restore(item) });
  }), [during, restore]);
  const add = useCallback(async (item: KbFinding) => {
    if (!await allow('Add «' + item.work.title + '» to Materials')) {return;}
    await during(item, async () => {
      const saved = await send<KbFindingImported>('POST', findingPath(item) + '/materials');
      invalidate('materials');
      toast('«' + item.work.title + (saved.importing ? '» is being added to Materials' : '» is in Materials'), 'ok',
        saved.material_id ? { label: 'Open', onClick: () => go('materials', { m: saved.material_id ?? undefined }) } : undefined);
    });
  }, [allow, during]);
  return { busy, add, skip, restore };
}
export type Decide = ReturnType<typeof useDecide>;

export function Decision({ item, decide }: { item: KbFinding; decide: Decide }): ReactNode {
  if (decide.busy.has(item.work.id) || item.importing) {return <span className="x-okd"><AnimalLoader size="icon"/>Adding…</span>;}
  if (isAdded(item)) {return <button type="button" className="x-okd" onClick={() => go('materials', { m: item.material_id ?? undefined })}><Icon name="check"/>In Materials</button>;}
  if (isAside(item)) {return <button type="button" className="btn ghost sm" onClick={() => void decide.restore(item)}>Bring back</button>;}
  return <><button type="button" className="btn line sm" data-act="x-add" data-id={item.id} onClick={() => void decide.add(item)}>Add</button>
    <button type="button" className="btn ghost sm" data-act="x-skip" data-id={item.id} onClick={() => void decide.skip(item)}>Not now</button></>;
}
