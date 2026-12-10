import { useCallback, useEffect, useId, useLayoutEffect, useRef } from 'react';
import type { KeyboardEvent, ReactNode, RefObject } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, m, useIsPresent } from 'motion/react';
import { EXIT, SPRING_LARGE } from './motion';
import { focusableIn } from './geometry';
import { IconButton } from './Button';
import { useMotionLevel } from './motionLevel';

function isHtmlElement(element: Element | null): element is HTMLElement {
  return element !== null && Object.prototype.isPrototypeOf.call(HTMLElement.prototype, element);
}

export interface ModalProps {
  open: boolean;
  onClose: () => void;
  /** Accessible name; rendered as the header unless `bare`. */
  title: string;
  /** Hide the default header (title + close) when the content brings its own. */
  bare?: boolean;
  children: ReactNode;
  className?: string;
  /** Element to focus first; defaults to the first focusable inside, else the dialog. */
  initialFocusRef?: RefObject<HTMLElement | null>;
  /** Darker scrim for first launch, where nothing behind is usable yet. */
  scrim?: 'normal' | 'strong';
  /** First launch cannot be dismissed by clicking outside. */
  dismissOnScrim?: boolean;
  /** First launch has no Escape either: it is closed by its own buttons. */
  dismissOnEscape?: boolean;
  testId?: string;
  /** Marks the dialog as a column for the layout audit (scripts/paneAudit.ts). */
  pane?: string;
  followThrough?: boolean;
  /** 'dialog' focuses the window itself (its title is read first) instead of the first control. */
  initialFocus?: 'first' | 'dialog';
}

/**
 * Modal window over the app: scrim, focus trap, Escape, focus returned to the opener.
 * Focus returns the moment `open` turns false — never after the exit animation.
 */
export function Modal(props: ModalProps) {
  const { open } = props;
  const opener = useRef<HTMLElement | null>(null);
  const rememberOpener = useCallback((target: HTMLElement | null) => { opener.current = target; }, []);
  useEffect(() => {
    if (!open) { return undefined; }
    const target = opener.current;
    return () => {
      if (target?.isConnected) { target.focus({ preventScroll: true }); }
    };
  }, [open]);
  return createPortal(
    <>
      <RememberModalOpener open={open} remember={rememberOpener} />
      <AnimatePresence>{open && <ModalLayer key="layer" {...props} />}</AnimatePresence>
    </>,
    document.body,
  );
}

function RememberModalOpener({ open, remember }: { open: boolean; remember: (target: HTMLElement | null) => void }) {
  // This sibling commits before the layer. A descendant's autoFocus can run before the layer's
  // layout effect, and the layer itself makes the rest of the document inert.
  useLayoutEffect(() => {
    if (!open) { return; }
    const current = document.activeElement;
    remember(isHtmlElement(current) ? current : null);
  }, [open, remember]);
  return null;
}

function ModalLayer({
  onClose, title, bare = false, children, className, initialFocusRef, scrim = 'normal',
  dismissOnScrim = true, dismissOnEscape = true, testId, pane, initialFocus = 'first', followThrough = false,
}: ModalProps) {
  const level = useMotionLevel();
  const titleId = useId();
  const present = useIsPresent();
  const layerRef = useRef<HTMLDivElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const onCloseRef = useRef(onClose);
  useLayoutEffect(() => { onCloseRef.current = onClose; }, [onClose]);

  // Background is inert while the dialog is open: no tabbing or clicking behind it.
  // A layout effect, so it is lifted before the parent hands focus back to the opener.
  useLayoutEffect(() => {
    if (!present) {
      layerRef.current?.setAttribute('inert', '');
      return undefined;
    }
    // AnimatePresence can revive this same layer before its exit finishes.
    layerRef.current?.removeAttribute('inert');
    const made: Array<Element> = [];
    for (const child of Array.from(document.body.children)) {
      if (child === layerRef.current || child.hasAttribute('inert') || child.tagName === 'SCRIPT') {
        continue;
      }
      if (child.classList.contains('kb-modal-layer') || child.getAttribute('role') === 'tooltip') {
        continue;
      }
      child.setAttribute('inert', '');
      made.push(child);
    }
    return () => { for (const el of made) { el.removeAttribute('inert'); } };
  }, [present]);

  useEffect(() => {
    if (!present) {
      return;
    }
    const dialog = dialogRef.current;
    if (!dialog) {
      return;
    }
    const target = initialFocusRef?.current ?? (initialFocus === 'dialog' ? dialog : focusableIn(dialog)[0] ?? dialog);
    target.focus({ preventScroll: true });
  }, [initialFocusRef, initialFocus, present]);

  // Escape with the focus lost to <body> (a pressed button unmounted, a window behind closed):
  // the topmost dialog still closes, as if the focus were in it (QA A32, A29). Inside a dialog
  // its own handler below decides.
  useEffect(() => {
    if (!present) {
      return undefined;
    }
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) {
        return;
      }
      const active = document.activeElement;
      if (active && active !== document.body && active.closest('.kb-modal-layer')) {
        return;
      }
      const layers = Array.from(document.querySelectorAll('.kb-modal-layer:not([data-closing])'));
      if (layers.at(-1) !== layerRef.current) {
        return;
      }
      event.preventDefault();
      if (dismissOnEscape) {
        onCloseRef.current();
      }
      else {
        dialogRef.current?.focus({ preventScroll: true });
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [present, dismissOnEscape]);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.stopPropagation();
      if (dismissOnEscape) {
        onCloseRef.current();
      }
      return;
    }
    if (event.key !== 'Tab') {
      return;
    }
    const dialog = dialogRef.current;
    if (!dialog) {
      return;
    }
    const items = focusableIn(dialog);
    const first = items[0];
    const last = items.at(-1);
    if (!first || !last) {
      event.preventDefault();
      dialog.focus();
      return;
    }
    const active = document.activeElement;
    if (event.shiftKey && (active === first || active === dialog)) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && active === last) {
      event.preventDefault();
      first.focus();
    }
  };

  return (
    // While exiting, the layer is inert and click-through: nothing waits for the animation.
    <div ref={layerRef} className="kb-modal-layer" data-closing={!present || undefined}>
      <m.div
        className={`kb-scrim${scrim === 'strong' ? ' kb-scrim--strong' : ''}`}
        initial={{ opacity: 0 }}
        animate={{ opacity: 1, transition: SPRING_LARGE }}
        exit={{ opacity: 0, transition: EXIT }}
        onMouseDown={() => { if (dismissOnScrim) { onCloseRef.current(); } }}
        data-testid={testId ? `${testId}-scrim` : undefined}
      />
      <m.div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className={`kb-modal${className ? ` ${className}` : ''}`}
        data-testid={testId}
        data-pane={pane}
        onKeyDown={onKeyDown}
        initial={level === 'off' ? false : { opacity: 0, scale: level === 'full' ? 0.97 : 1, y: level === 'full' ? 8 : 0 }}
        animate={{ opacity: 1, scale: 1, y: 0, transition: level === 'off' ? { duration: 0 }
          : followThrough && level === 'full' ? { type: 'spring', visualDuration: 0.26, bounce: 0.22 } : SPRING_LARGE }}
        exit={{ opacity: 0, scale: level === 'full' ? 0.98 : 1, transition: level === 'off' ? { duration: 0 } : EXIT }}
      >
        {bare ? (
          <h2 id={titleId} className="kb-visually-hidden">{title}</h2>
        ) : (
          <header className="kb-modal__head">
            <h2 id={titleId} className="kb-modal__title">{title}</h2>
            <IconButton icon="close" label="Close" onClick={() => onCloseRef.current()} />
          </header>
        )}
        {children}
      </m.div>
    </div>
  );
}
