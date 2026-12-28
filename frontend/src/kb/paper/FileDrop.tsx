import { useEffect } from 'react';
import { useServices } from '../state/context';
import { watchFiles } from './drop49.jsx';
import { rememberOrigin } from './morph.js';

export function FileDrop() {
  const { bridge, library, ui } = useServices();
  useEffect(() => {
    const inbox = () => library.getState().folders.find((f) => f.system);
    return watchFiles(() => inbox()?.name ?? 'Inbox', (target, files, origin) => {
      if (target === 'chat') {
        document.querySelector<HTMLElement>('.kb-main:not([hidden]) .cmp')?.dispatchEvent(new CustomEvent('paper-files', { detail: files }));
        return;
      }
      const folderId = inbox()?.id;
      if (!folderId) { ui.getState().showToast({ text: 'Connect the library first', tone: 'problem' }); return; }
      rememberOrigin(origin);
      if (bridge.nativeIntake) {
        void bridge.nativeIntake.droppedMaterialFiles(files).then((batch) => {
          ui.getState().setAddMaterialOpen(true, {
            folderId,
            files: batch.accepted.map((a) => ({
              path: a.path,
              name: a.name,
              size: a.size,
              selectionId: a.selectionId,
              sha256: a.sha256,
            })),
            unreadable: Math.max(0, files.length - batch.accepted.length - batch.rejected.length),
            rejected: batch.rejected.map((r) => `${r.name}: ${r.reason}`),
          });
        }).catch((error: unknown) => ui.getState().showToast({ text: String(error), tone: 'problem' }));
        return;
      }
      const read = bridge.droppedMediaFile
        ? files.map((f) => ({ choice: bridge.droppedMediaFile?.(f) ?? null, size: f.size }))
          .filter((x): x is { choice: NonNullable<typeof x.choice>; size: number } => x.choice !== null)
          .map((x) => ({ path: x.choice.path, name: x.choice.name, size: x.size }))
        : [];
      ui.getState().setAddMaterialOpen(true, { folderId, files: read, unreadable: files.length - read.length });
    });
  }, [bridge, library, ui]);
  return null;
}
