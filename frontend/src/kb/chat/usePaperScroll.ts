import type { RefObject } from 'react';
import { useLayoutEffect } from 'react';

// chat.js onScroll / markRail, with the editable message field in place of the textarea.
export function usePaperScroll(scope: RefObject<HTMLElement | null>, scroll: RefObject<HTMLElement | null>, id: string | null) {
  useLayoutEffect(() => {
    const ch = scope.current;
    const sc = scroll.current;
    if (!ch || !sc || !id) { return; }
    const dock = ch.querySelector<HTMLElement>('.ch-dock');
    let lastInput = -Infinity;
    let lastTop = sc.scrollTop;
    const input = () => { lastInput = performance.now(); };
    const update = () => {
      const top = sc.scrollTop, dy = top - lastTop;
      lastTop = top;
      const dist = sc.scrollHeight - top - sc.clientHeight;
      const user = performance.now() - lastInput < 900;
      if (dock) {
        const field = dock.querySelector('.cmp__field');
        const typing = dock.contains(document.activeElement) && field?.textContent?.trim();
        if (user && !typing) { dock.dataset.compact = String(dist > 160); }
        else if (dist < 48) { dock.dataset.compact = 'false'; }
        dock.dataset.away = String(dist >= 220);
      }
      if (top < 60 || (user && dy < -3)) { ch.setAttribute('data-head', 'shown'); }
      else if (user && dy > 3 && top > 140) { ch.setAttribute('data-head', 'hidden'); }
    };
    const expand = (e: Event) => {
      const latest = dock?.querySelector('.cmp-latest');
      if (dock && (!latest || !e.composedPath().includes(latest))) { dock.dataset.compact = 'false'; }
    };
    const events = ['wheel', 'touchmove', 'pointerdown', 'keydown'];
    events.forEach(name => sc.addEventListener(name, input, { passive: true }));
    sc.addEventListener('scroll', update);
    dock?.addEventListener('pointerdown', expand);
    dock?.addEventListener('focusin', expand);
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => {
      if (dock) { ch.style.setProperty('--dock-h', dock.offsetHeight + 'px'); }
      update();
    });
    if (dock) { observer?.observe(dock); }
    observer?.observe(sc);
    if (sc.firstElementChild) { observer?.observe(sc.firstElementChild); }
    update();
    return () => {
      observer?.disconnect();
      sc.removeEventListener('scroll', update);
      events.forEach(name => sc.removeEventListener(name, input));
      dock?.removeEventListener('pointerdown', expand);
      dock?.removeEventListener('focusin', expand);
      ch.dataset.head = 'shown';
      if (dock) { dock.dataset.compact = 'false'; }
    };
  }, [scope, scroll, id]);
}
