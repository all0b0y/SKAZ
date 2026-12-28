import { useEffect, useRef, useState } from 'react';
import { go, notifyResult, toast } from '../core';
import { isPageHidden } from '../shared/visibility';
import { changed } from './actions';
import type { Removal } from './actions';
import { RemovalDialog } from './Controls';
import { readActive } from './ingestion';
import type { Track } from './ingestion';
import { active, problem, queued, setQueue, useQueue } from './queue';

declare global {
  interface WindowEventMap {
    'paper:remove-materials': CustomEvent<Removal>;
  }
}

const units = (n: number) => n + (n === 1 ? ' material' : ' materials');

/** One message for the whole batch. The details stay where the file is and in Notifications. */
function announce(batch: ReadonlyArray<Track>) {
  const failed = batch.filter(problem);
  const added = new Set(batch.flatMap(row => row.stage === 'done' ? [row.id ?? row.key] : [])).size;
  const [first] = failed;
  if (first) {
    toast(failed.length === 1 && !added ? first.name + ' — ' + (first.info ?? 'needs attention') :
      (added ? units(added) + ' added, ' + failed.length : units(failed.length)) + (failed.length === 1 ? ' needs' : ' need') + ' attention',
      'error', {label:'Show', onClick:() => go('notifications')});
  } else if (added) {
    notifyResult();
    const only = batch.length === 1 ? batch[0] : undefined;
    toast(units(added) + ' added', 'ok', {label:'Show', onClick:() => go('materials', {m:only?.id})});
  } else if (batch.some(row => row.stage === 'duplicate')) {
    toast('Already in your library', 'info', {label:'Open', onClick:() => go('materials', {m:batch.find(row => row.id)?.id})});
  }
}

/** Follows imports to their end. It has no window of its own. */
export function IntakeWatch() {
  const rows = useQueue();
  const [removal, setRemoval] = useState<Removal>();
  const [tries, retry] = useState(0);
  const batch = useRef(new Set<string>());
  useEffect(() => {
    const remove = (event: CustomEvent<Removal>) => setRemoval(event.detail);
    const reset = () => setRemoval(undefined);
    window.addEventListener('paper:remove-materials', remove);
    window.addEventListener('paper:library-changed', reset);
    return () => {
      window.removeEventListener('paper:remove-materials', remove);
      window.removeEventListener('paper:library-changed', reset);
    };
  }, []);
  const seen = useRef(new Set<string>());
  useEffect(() => {
    for (const row of rows) {if (active(row) || !seen.current.has(row.key)) {batch.current.add(row.key);}}
    seen.current = new Set(rows.map(row => row.key));
    if (rows.some(active) || !batch.current.size) {return;}
    const finished = rows.filter(row => batch.current.has(row.key));
    batch.current.clear();
    announce(finished);
  }, [rows]);
  useEffect(() => {
    const reading = rows.filter(row => row.stage === 'reading' && row.id);
    if (!reading.length) {return;}
    let live = true;
    let timer = 0;
    async function refresh() {
      try {
        const updated = new Map((await readActive(reading)).map(row => [row.key, row]));
        if (!live) {return;}
        retry(0);
        setQueue(queued().map(row => updated.get(row.key) ?? row));
        if ([...updated.values()].some(row => !active(row))) {changed();}
      } catch {
        if (live) {retry(n => n + 1);}
      }
    }
    function schedule() {
      clearTimeout(timer);
      if (!isPageHidden()) {timer = window.setTimeout(() => void refresh(), Math.min(30_000, 2500 * 2 ** tries));}
    }
    schedule();
    document.addEventListener('paper-visibility', schedule);
    return () => {
      live = false;
      clearTimeout(timer);
      document.removeEventListener('paper-visibility', schedule);
    };
  }, [rows, tries]);
  return removal ? <RemovalDialog removal={removal} close={() => setRemoval(undefined)}/> : null;
}
