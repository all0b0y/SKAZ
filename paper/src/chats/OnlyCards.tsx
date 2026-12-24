import { Fragment, useLayoutEffect, useRef } from 'react';
import type { ReactNode } from 'react';
import type { Card } from './beside';

/** A conversation without messages yet: the cards of its page above the field. It opens at the newest one, from its first line. */
export function OnlyCards({ cards = [], children }: { cards?: ReadonlyArray<Card>; children: ReactNode }) {
  const screen = useRef<HTMLDivElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const column = useRef<HTMLDivElement>(null);
  const dock = useRef<HTMLDivElement>(null);
  const left = useRef(false);
  const last = cards.at(-1)?.key;
  useLayoutEffect(() => {
    const sc = scroll.current, col = column.current, field = dock.current;
    if (!sc || !col || !field) {return;}
    left.current = false;
    const place = () => {
      screen.current?.style.setProperty('--dock-h', field.offsetHeight + 'px');
      const card = col.lastElementChild;
      if (left.current || !card) {return;}
      const top = card.getBoundingClientRect().top - col.getBoundingClientRect().top - Number.parseFloat(getComputedStyle(col).paddingTop);
      sc.scrollTop = Math.min(top, sc.scrollHeight - sc.clientHeight);
    };
    place();
    // Papers join the card after it is drawn. Once the user has scrolled, the page stays where they put it.
    const size = new ResizeObserver(place);
    size.observe(col);
    size.observe(field);
    const user = () => { left.current = true; };
    const events = ['wheel', 'touchmove', 'pointerdown', 'keydown'] as const;
    events.forEach(name => sc.addEventListener(name, user, { passive: true }));
    return () => {
      size.disconnect();
      events.forEach(name => sc.removeEventListener(name, user));
    };
  }, [last]);
  return <div className="ch" ref={screen}>
    <div className="ch-scroll" ref={scroll}><div className="ch-col" ref={column}>{cards.map(card => <Fragment key={card.key}>{card.node}</Fragment>)}</div></div>
    <div className="ch-dock" ref={dock}>{children}</div>
  </div>;
}
