import { useLayoutEffect, useRef } from 'react';
import type { ReactNode } from 'react';
import { IconButton } from './Button';
import './fileToolDialog.css';

export function FileToolDialog({ title, close, children, preview = false }: {
  title: string; close: () => void; children: ReactNode; preview?: boolean;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const el = dialog.current;
    if (!el) { return undefined; }
    el.showModal();
    if (preview) { el.querySelector<HTMLButtonElement>('.rf53-dlg__f button')?.focus(); }
    return () => el.close();
  }, [preview]);
  return <dialog ref={dialog} className={preview ? 'dialog rf53-dlg' : 'kb-filetool-dialog'}
    aria-label={title} onCancel={event => { event.preventDefault(); close(); }}
    onKeyDown={event => event.stopPropagation()}
    onPointerDown={event => {
      if (!preview || event.target !== event.currentTarget) { return; }
      const { left, right, top, bottom } = event.currentTarget.getBoundingClientRect();
      if (event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom) { close(); }
    }}>
    {!preview && <header><h3>{title}</h3><IconButton icon="close" label="Close" onClick={close} /></header>}
    {children}
  </dialog>;
}
