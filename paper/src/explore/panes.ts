import { useCallback, useSyncExternalStore } from 'react';
import { go } from '../core';

/** `from`: closing the paper leads back to the papers that are being sorted. */
export type Pane = { kind: 'paper'; id: string; from?: 'sort' } | { kind: 'dossier' } | { kind: 'sort' };
// What was open beside each conversation, so a topic is found as it was left. `null`: the user closed it.
const left = new Map<string, Pane | null>();
const listeners = new Set<() => void>();
const subscribe = (tell: () => void) => { listeners.add(tell); return () => { listeners.delete(tell); }; };
export function keepPane(topicId: string, pane: Pane | null) {
  left.set(topicId, pane);
  listeners.forEach(tell => tell());
}
export function usePane(topicId: string) {
  const pane = useSyncExternalStore(subscribe, () => left.get(topicId));
  const show = useCallback((next: Pane | null) => keepPane(topicId, next), [topicId]);
  return [pane, show] as const;
}
/** Opens a topic with something beside its conversation, from any page. */
export function openBeside(topicId: string, pane: Pane) {
  keepPane(topicId, pane);
  go('explore', { t: topicId });
}
export const openPaper = (topicId: string, workId: string) => openBeside(topicId, { kind: 'paper', id: workId });
