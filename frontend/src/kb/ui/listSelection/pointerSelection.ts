import { useCallback, useEffect, useRef, useState } from 'react';
import type { MouseEvent, PointerEvent as ReactPointerEvent, RefObject } from 'react';

const IGNORE = '[data-sel-ignore], input, textarea, select, [contenteditable=""], [contenteditable="true"], [role="textbox"]';
export interface PointerFeedback { hold?: boolean; x: number; y: number; width: number; height: number }

/** Keep pointer feedback inside the surface, away from the open-row bridge. */
function feedbackBounds(list: HTMLElement) {
  const bounds = list.getBoundingClientRect();
  const side = list.closest<HTMLElement>('[data-pane="side"]');
  const right = side ? Math.min(bounds.right, side.getBoundingClientRect().right - (Number.parseFloat(getComputedStyle(side).paddingRight) || 0)) : bounds.right;
  return { bounds, right };
}

interface Options {
  listRef: RefObject<HTMLElement | null>;
  ids: ReadonlyArray<string>;
  selected: ReadonlySet<string>;
  can: (id: string) => boolean;
  onChange: (ids: ReadonlySet<string>, focus: string | null, anchor: string | null) => void;
  resetKey?: unknown;
}
interface Band {
  pointerId: number;
  x: number;
  y: number;
  base: ReadonlySet<string>;
  moved: boolean;
}

/** A scrollbar press is not content selection (including non-overlay scrollbars). */
export function onScrollbar(el: Element, event: PointerEvent): boolean {
  if (!(el instanceof HTMLElement)) {
    return false;
  }
  const scrolls = el.scrollHeight > el.clientHeight || el.scrollWidth > el.clientWidth;
  if (!scrolls || !el.clientWidth) {
    return false;
  }
  const r = el.getBoundingClientRect();
  return event.clientX - r.left - el.clientLeft >= el.clientWidth || event.clientY - r.top - el.clientTop >= el.clientHeight;
}

/** Marquee selection starts on empty space. Rows keep ordinary click and native drag, also after a hold. */
export function usePointerSelection(options: Options) {
  const latest = useRef(options);
  latest.current = options;
  const band = useRef<Band | null>(null);
  const hold = useRef<{ id: number; x: number; y: number; timer: number } | null>(null);
  const suppressClick = useRef(false);
  const [feedback, setFeedback] = useState<PointerFeedback | null>(null);
  const cancel = useCallback(() => {
    if (hold.current) { window.clearTimeout(hold.current.timer); hold.current = null; }
    const from = band.current;
    band.current = null;
    setFeedback(null);
    const list = latest.current.listRef.current;
    if (from && list?.hasPointerCapture?.(from.pointerId)) {
      list.releasePointerCapture(from.pointerId);
    }
  }, []);

  const reset = useCallback(() => {
    const interrupted = band.current !== null;
    cancel();
    suppressClick.current = interrupted || suppressClick.current;
  }, [cancel]);
  useEffect(() => {
    const abort = reset;
    const move = (event: PointerEvent) => {
      const press = hold.current;
      if (press?.id === event.pointerId && Math.hypot(event.clientX - press.x, event.clientY - press.y) > 6) { cancel(); }
      const box = band.current;
      if (box && box.pointerId === event.pointerId) {
        const o = latest.current;
        const list = o.listRef.current;
        if (!list) { abort(); return; }
        const { bounds, right: edge } = feedbackBounds(list);
        const x = Math.max(bounds.left, Math.min(edge, event.clientX)) - bounds.left + list.scrollLeft;
        const y = Math.max(bounds.top, Math.min(bounds.bottom, event.clientY)) - bounds.top + list.scrollTop;
        if (!box.moved && Math.hypot(x - box.x, y - box.y) < 4) {
          return;
        }
        box.moved = true;
        const left = Math.min(x, box.x), top = Math.min(y, box.y);
        const right = Math.max(x, box.x), bottom = Math.max(y, box.y);
        const next = new Set([...box.base].filter((id) => o.ids.includes(id) && o.can(id)));
        for (const row of list.querySelectorAll<HTMLElement>('[data-sel-id]')) {
          const id = row.getAttribute('data-sel-id');
          if (!id || !o.ids.includes(id) || !o.can(id) || row.closest('[inert], [hidden]')
            || row.closest('[data-sel-list]') !== list) { continue; }
          const r = row.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) {
            continue;
          }
          const rx = r.left - bounds.left + list.scrollLeft, ry = r.top - bounds.top + list.scrollTop;
          if (rx < right && rx + r.width > left && ry < bottom && ry + r.height > top) {
            next.add(id);
          }
        }
        const drawX = Math.max(bounds.left, left - list.scrollLeft + bounds.left);
        const drawY = Math.max(bounds.top, top - list.scrollTop + bounds.top);
        setFeedback({ x: drawX, y: drawY,
          width: Math.max(0, Math.min(edge, right - list.scrollLeft + bounds.left) - drawX),
          height: Math.max(0, Math.min(bounds.bottom, bottom - list.scrollTop + bounds.top) - drawY) });
        const order = o.ids.filter((id) => next.has(id));
        o.onChange(next, order.at(-1) ?? null, order[0] ?? null);
        event.preventDefault();
      }
    };
    const end = (event: PointerEvent) => {
      if (hold.current?.id === event.pointerId) { cancel(); }
      if (band.current?.pointerId === event.pointerId) {
        const moved = band.current.moved;
        cancel();
        suppressClick.current = moved;
      }
    };
    const cancelled = (event: PointerEvent) => {
      if (hold.current?.id === event.pointerId || band.current?.pointerId === event.pointerId) {
        abort();
      }
    };
    const key = (event: KeyboardEvent) => { if (event.key === 'Escape') { abort(); } };
    const cancelHold = () => { if (hold.current) { cancel(); } };
    document.addEventListener('pointermove', move, { capture: true, passive: false });
    document.addEventListener('pointerup', end, true);
    document.addEventListener('pointercancel', cancelled, true);
    window.addEventListener('keydown', key, true);
    window.addEventListener('blur', abort);
    document.addEventListener('dragstart', cancelHold, true);
    document.addEventListener('scroll', cancelHold, true);
    return () => {
      abort();
      document.removeEventListener('pointermove', move, true);
      document.removeEventListener('pointerup', end, true);
      document.removeEventListener('pointercancel', cancelled, true);
      window.removeEventListener('keydown', key, true);
      window.removeEventListener('blur', abort);
      document.removeEventListener('dragstart', cancelHold, true);
      document.removeEventListener('scroll', cancelHold, true);
    };
  }, [cancel, reset]);
  useEffect(reset, [options.resetKey, reset]);
  const emptyDown = (event: ReactPointerEvent<HTMLElement>) => {
    const o = latest.current;
    const list = o.listRef.current;
    const target = event.target instanceof Element ? event.target : null;
    if (!list || !target || !list.contains(target) || event.defaultPrevented || event.button !== 0 || event.isPrimary === false) { return; }
    // Suppression belongs to the completed marquee, not the next real press on a row.
    suppressClick.current = false;
    const row = target.closest<HTMLElement>('[data-sel-id]');
    if (row && o.ids.length && !o.selected.size && !event.metaKey && !event.ctrlKey && !event.shiftKey && !target.closest(IGNORE)) {
      const id = row.dataset.selId;
      if (!id || !o.can(id)) { return; }
      cancel();
      const { pointerId, clientX: x, clientY: y } = event;
      setFeedback({ hold: true, x, y, width: 0, height: 0 });
      hold.current = { id: pointerId, x, y, timer: window.setTimeout(() => {
        cancel();
        if (!latest.current.ids.includes(id) || !latest.current.can(id)) { return; }
        suppressClick.current = true;
        latest.current.onChange(new Set([id]), id, id);
      }, 330) };
      return;
    }
    if (!o.ids.length || row
      || target.closest(`${IGNORE}, button, a, label, h1, h2, h3, p, thead, [data-sel-keep], [role="separator"], [role="listbox"]`)
      || document.querySelector('.kb-popover, .kb-modal-layer:not([data-closing])') || onScrollbar(target, event.nativeEvent)) { return; }
    reset();
    const bounds = list.getBoundingClientRect();
    const base = new Set(event.metaKey || event.ctrlKey || event.shiftKey ? o.selected : []);
    band.current = { pointerId: event.pointerId, x: event.clientX - bounds.left + list.scrollLeft,
      y: event.clientY - bounds.top + list.scrollTop, base, moved: false };
    o.onChange(base, null, null);
    list.focus({ preventScroll: true });
    list.setPointerCapture?.(event.pointerId);
    event.preventDefault();
  };
  const consumeClick = (event: MouseEvent<HTMLElement>) => {
    if (!suppressClick.current || event.detail === 0) {
      return false;
    }
    suppressClick.current = false;
    return true;
  };
  return { emptyDown, consumeClick, reset, feedback };
}
