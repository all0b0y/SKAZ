import { useSyncExternalStore } from 'react';

/** One value shared by the whole window. */
export function atom<T>(initial: T) {
  let value = initial;
  const listeners = new Set<() => void>();
  const subscribe = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };
  const get = () => value;
  return { get, subscribe, use: () => useSyncExternalStore(subscribe, get), set(next: T) {
    value = next;
    listeners.forEach(fn => fn());
  } };
}
