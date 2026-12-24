import { useEffect, useState } from 'react';
import type { PropsWithChildren, ReactNode } from 'react';
import { go, Icon, Titlebar } from '../core';
import type { Section } from '../core';
import { ExploreName } from '../explore/Title';
import type { Mood } from '../shared/face/looks';

const names = {
  materials: ['library', 'Materials'], wiki: ['book-open', 'Wiki'], graph: ['graph', 'Graph'],
  study: ['layers', 'Study'], notifications: ['bell', 'Notifications'],
  settings: ['settings', 'Settings'],
} as const satisfies Record<Exclude<Section, 'chats' | 'explore'>, readonly [string, string]>;

type Props = PropsWithChildren<{
  section: keyof typeof names | 'explore';
  /** What Explore's agent is doing. Its character stands in the bar in place of an icon. */
  mood?: Mood;
  /** What is open inside the section. Without it the section itself is the page. */
  now?: ReactNode;
  /** Where the section's name leads while something inside it is open. A page with a heading of its own
   * passes only this, and the bar does not repeat that heading. */
  up?: () => void;
  /** The kind of thing that is open, for a page that carries its own heading. */
  path?: string;
  /** That page's title. It joins the bar only once the heading has scrolled away. */
  late?: { title: string; shown: boolean };
  /** The page's numbers, in the words it already used in its heading. */
  meta?: ReactNode;
}>;

/** The bar above the sheet: where you are, the page's numbers and its one action. A page has no second title. */
export function Strip({ section, mood = 'idle', now, up, path, late, meta, children }: Props) {
  const [icon, title] = section === 'explore' ? [] : names[section];
  return <Titlebar>
    <div className="tb-crumb">
      {icon && <Icon name={icon}/>}
      {section === 'explore' ? <ExploreName mood={mood} back={now === undefined && !up ? undefined : up ?? (() => go(section))}/>
        : now === undefined && !up ? <h1>{title}</h1>
        : <button type="button" onClick={up ?? (() => go(section))}>{title}</button>}
      {now !== undefined && <><Icon name="chevron-right" className="gt"/><h1>{now}</h1></>}
      {path && <><Icon name="chevron-right" className="gt"/><span>{path}</span></>}
      {late && <span className="tb-late" data-shown={late.shown} aria-hidden="true"><Icon name="chevron-right" className="gt"/><b>{late.title}</b></span>}
    </div>
    {meta && <div className="tb-meta">{meta}</div>}
    <span className="tb-gap"/>
    {children}
  </Titlebar>;
}

/** Whether a page's own heading has left the sheet. Give the callback to that heading. */
export function usePast(): [boolean, (heading: HTMLElement | null) => void] {
  const [past, set] = useState(false);
  const [heading, attach] = useState<HTMLElement | null>(null);
  useEffect(() => {
    if (!heading) {return;}
    const observer = new IntersectionObserver(([entry]) => set(!!entry && !entry.isIntersecting && entry.boundingClientRect.top < (entry.rootBounds?.top ?? 0)),
      { root: heading.closest('.pg') });
    observer.observe(heading);
    return () => observer.disconnect();
  }, [heading]);
  return [past, attach];
}

/** A number in the bar: the figure is darker than its word. */
export function Figure({ value, one, many = one + 's' }: { value: number | undefined; one: string; many?: string }) {
  return <span><b>{value ?? '—'}</b> {value === 1 ? one : many}</span>;
}
