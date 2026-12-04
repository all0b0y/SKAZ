import type { StoreApi } from 'zustand/vanilla';
import { errorText } from '../api/client';
import type { ToastData } from '../ui/Toast';
import type { UiState } from './ui';

export type DeletionKind = 'chat' | 'material' | 'page';

interface Batch {
  kind: DeletionKind;
  ids: ReadonlyArray<string>;
  remove: (ids: ReadonlyArray<string>) => Promise<void>;
  started?: boolean;
}

export interface BatchDeletionState {
  deletions: ReadonlyArray<Batch>;
  deletionToast: ToastData | null;
  stageDeletion: (kind: DeletionKind, ids: ReadonlyArray<string>, remove: Batch['remove']) => void;
  cancelDeletions: () => void;
}

/** Rows are hidden in this window while Undo is available. Only the visible toast's expiry issues requests. */
export function createBatchDeletion(
  set: StoreApi<UiState>['setState'],
  get: StoreApi<UiState>['getState'],
  nextToastId: () => number,
): BatchDeletionState {
  const cancelDeletions = () => {
    if (get().deletionToast) { set(s => ({ deletions: s.deletions.filter(b => b.started), deletionToast: null })); }
  };
  return {
    deletions: [], deletionToast: null, cancelDeletions,
    stageDeletion: (kind, ids, remove) => {
      const current = get().deletions;
      const hidden = new Set(current.filter(b => b.kind === kind).flatMap(b => b.ids));
      const fresh = [...new Set(ids)].filter(id => !hidden.has(id));
      if (!fresh.length) { return; }
      const deletions: Array<Batch> = [...current, { kind, ids: fresh, remove }];
      const pending = deletions.filter(b => !b.started);
      const total = pending.reduce((n, b) => n + b.ids.length, 0);
      const noun = pending.every(b => b.kind === kind) ? kind : 'item';
      const id = nextToastId();
      const expire = () => {
        if (get().deletionToast?.id !== id) { return; }
        set(s => ({ deletionToast: null, deletions: s.deletions.map(b => b.started ? b : { ...b, started: true }) }));
        void (async () => {
          for (const batch of pending) {
            try { await batch.remove(batch.ids); }
            catch (error) { get().showToast({ text: errorText(error), tone: 'problem' }); }
            finally { set(s => ({ deletions: s.deletions.filter(b => b.ids !== batch.ids) })); }
          }
        })();
      };
      set({ deletions, deletionToast: { id, text: total + ' ' + noun + (total === 1 ? '' : 's') + ' deleted',
        action: { label: 'Undo', run: cancelDeletions }, onExpire: expire } });
    },
  };
}
