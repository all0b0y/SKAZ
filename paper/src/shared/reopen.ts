import { useLayoutEffect, useRef } from 'react';
import { libraryKey } from './library';
import { get } from './network';
import { go, useRoute } from './state';

// The reference has a tab strip for chats and one full-page reader for materials.
// Store only opaque ids. Never replay a query, draft, playback time or temporary link.
const key = 'paper.openMaterial';
export function useReopen(libraryId: string | null | undefined, enabled: boolean) {
  const route = useRoute();
  const started = useRef(false);
  useLayoutEffect(() => {
    if (!libraryId) {return;}
    const first = !started.current;
    started.current = true;
    try {
      if (!enabled) {
        localStorage.removeItem(key);
        localStorage.removeItem(libraryKey('paper.openChatIds'));
        return;
      }
      const prefix = libraryId + ':';
      const saved = localStorage.getItem(key);
      if (route.s === 'materials' && route.p.m) {
        localStorage.setItem(key, prefix + route.p.m);
        return;
      }
      if (!saved) {return;}
      localStorage.removeItem(key);
      if (!first || !saved.startsWith(prefix)) {return;}
      const id = saved.slice(prefix.length);
      if (!/^[\w-]{1,128}$/.test(id)) {return;}
      // Do not open a stale reader, or steal focus after another navigation.
      let cancelled = false;
      void get<{items: Array<{id: string}>}>('/kb/paper/materials', {selected:id, limit:1}).then(result => {
        if (!cancelled && result.items[0]?.id === id) {go('materials', {m:id});}
      }).catch(() => { /* Keep Home available if this material cannot be read. */ });
      return () => {cancelled = true;};
    } catch { /* Storage may be unavailable. */ }
  }, [libraryId, enabled, route]);
}
