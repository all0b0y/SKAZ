import { useSyncExternalStore } from 'react';
import type { Track } from './ingestion';

declare global {
  interface WindowEventMap {
    'paper:intake-status': CustomEvent<Track>;
    'paper:materials-deleted': CustomEvent<Array<string>>;
  }
}

// What was added in this window and is not settled yet. The material row, a file in the chat and
// Notifications all read this one list, so a problem is never told twice in different words.
export const active = (row: Track) => row.stage === 'reading' || row.stage === 'waiting' || row.stage === 'saving';
export const problem = (row: Track) => !row.cancelled && (row.stage === 'failed' || row.stage === 'review' || row.stage === 'rejected');

let rows: ReadonlyArray<Track> = [];
const listeners = new Set<() => void>();
const incoming = new Map<string, Track>();
let frame = 0;

export const queued = () => rows;
export function setQueue(next: ReadonlyArray<Track>) {
  if (next === rows) {return;}
  rows = next;
  listeners.forEach(fn => fn());
}
export function dismiss(key: string) { setQueue(rows.filter(row => row.key !== key)); }
function subscribe(fn: () => void) { listeners.add(fn); return () => {listeners.delete(fn);}; }
export const useQueue = () => useSyncExternalStore(subscribe, queued);

// One update a frame, however many files arrive at once.
function receive({detail}: CustomEvent<Track>) {
  incoming.set(detail.key, detail);
  if (frame) {return;}
  frame = requestAnimationFrame(() => {
    frame = 0;
    // A finished row stays until its whole batch is done, so the batch is counted together.
    const working = rows.some(active);
    const byKey = new Map(rows.flatMap(row => working || problem(row) || incoming.has(row.key) ? [[row.key, row]] : []));
    for (const row of incoming.values()) {byKey.set(row.key, row);}
    incoming.clear();
    setQueue([...byKey.values()]);
  });
}
function retire({detail}: CustomEvent<Array<string>>) {
  const ids = new Set(detail);
  for (const row of incoming.values()) {if (row.id && ids.has(row.id)) {incoming.delete(row.key);}}
  if (rows.some(row => row.id && ids.has(row.id))) {setQueue(rows.filter(row => !row.id || !ids.has(row.id)));}
}
export function resetQueue() {
  cancelAnimationFrame(frame);
  frame = 0;
  incoming.clear();
  setQueue([]);
}
window.addEventListener('paper:intake-status', receive);
window.addEventListener('paper:materials-deleted', retire);
window.addEventListener('paper:library-changed', resetQueue);
