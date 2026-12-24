import { useEffect, useSyncExternalStore } from 'react';
import { get, useData } from '../core';
import type { Material, Page } from './catalog';
import { problem, useQueue } from './queue';

// A book with one unread page or a changed source is not broken. These four stopped and wait for the user.
const groups = [['failed', 'Import failed'], ['ingest_failed', 'Wiki failed'], ['interrupted', 'Wiki interrupted'], ['paused', 'Wiki paused']] as const;
const seenKey = 'paper.problemsSeen';
const listeners = new Set<() => void>();
let seen = Number(localStorage.getItem(seenKey)) || 0;
export function seeProblems(total: number) {
  if (total === seen) {return;}
  seen = total;
  try {localStorage.setItem(seenKey, String(total));} catch { /* The dot comes back after a restart. */ }
  listeners.forEach(fn => fn());
}
const useSeen = () => useSyncExternalStore(fn => {listeners.add(fn); return () => {listeners.delete(fn);};}, () => seen);

/** Everything that stopped, counted from its current state. A solved problem disappears by itself. */
export function useProblems(on: boolean) {
  const {data} = useData(on ? 'materials:paper:problems' : null, () => get<Page<Material>>('/kb/paper/materials', {limit: 1}), true);
  const refused = useQueue().filter(row => problem(row) && !row.id);
  const found = groups.flatMap(([id, label]) => {
    const count = data?.counts?.[id];
    return count ? [{id, label, count}] : [];
  });
  const total = refused.length + found.reduce((sum, group) => sum + group.count, 0);
  const known = useSeen();
  // Fewer than last time means some were solved, so the next one is news again.
  useEffect(() => {if (data && total < known) {seeProblems(total);}}, [data, total, known]);
  return {found, refused, total, ready: !!data, fresh: total > known};
}
