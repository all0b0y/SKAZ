import { useEffect, useLayoutEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { go, Icon, useRoute } from '../core';
import type { Section } from '../core';
import { AnimalLoader } from '../shared/AnimalLoader';
import { Face, FaceSpot, useMainFace } from '../shared/face/Face';
import { slot } from '../shared/dom';
import { active, useQueue } from '../materials/queue';
import { useCounts, useLiveSearch } from './counts';
import { FindCard } from './FindCard';
import { slideHighlight } from './highlight';
import { keys } from './keys';
import { Wordmark } from './Mark';
import { Vault } from './Vault';

const sections = [
  ['materials', 'library', 'Materials'], ['wiki', 'book-open', 'Wiki'], ['graph', 'graph', 'Graph'],
  ['explore', 'compass', 'Explore'], ['study', 'layers', 'Study'],
] as const satisfies ReadonlyArray<readonly [Section, string, string]>;

/** A chat can stop to ask while it is on screen in the sheet. Its mark stays visible on the narrow card. */
function useWaiting() {
  const [waiting, wait] = useState(false);
  useEffect(() => {
    const listen = (event: Event) => wait('detail' in event && event.detail === true);
    window.addEventListener('paper:waiting', listen);
    return () => window.removeEventListener('paper:waiting', listen);
  }, []);
  return waiting;
}

type Props = { ready: boolean; open: boolean; unread: number; toggle: () => void; find: () => void };

/** The card on the left: open, with the section's own panel in its middle, or folded into a strip of icons.
 * Only the visible form carries the section hooks, so each of them exists once. */
export function Sidebar({ ready, open, unread, toggle, find }: Props) {
  const { s, p } = useRoute();
  const [hosts] = useState(() => ({
    card: slot('.kb-sb'), wide: slot('.kb-sb__wide'), top: slot('.kb-sb__top'), foot: slot('.kb-sb__foot'), mini: slot('.kb-sb__mini'),
  }));
  const counts = useCounts(ready, s);
  const live = useLiveSearch(ready, s !== 'explore');
  const look = useMainFace();
  // The agent's character is the icon of its section.
  const icon = (id: Section, name: string) => id !== 'explore' ? <Icon name={name}/>
    : <Face look={look} size={26} live mood={live && live.search.state !== 'paused' ? 'search' : 'idle'}/>;
  const waiting = useWaiting();
  const adding = useQueue().some(active);
  // The chat to come back to from another section.
  const [lastChat, keepChat] = useState(p.c);
  if (s === 'chats' && lastChat !== p.c) {keepChat(p.c);}
  useEffect(() => slideHighlight(hosts.wide), [hosts]);
  // Folding hides the button that was pressed. Hand the focus to its twin before the old one goes inert.
  useLayoutEffect(() => {
    if (hosts.card.contains(document.activeElement)) {
      hosts[open ? 'top' : 'mini'].querySelector<HTMLElement>('[data-act=side-toggle]')?.focus({ preventScroll: true });
    }
    hosts.wide.toggleAttribute('inert', !open);
  }, [open, hosts]);

  const hook = (id: Section) => open ? { 'data-rail': id } : {};
  const current = (id: Section) => s === id ? 'page' as const : undefined;
  const news = unread ? 'Notifications, ' + unread + ' new' : 'Notifications';
  const mini = (id: Section, name: string, label: string, hint?: ReactNode, extra?: ReactNode, open_ = () => go(id)) =>
    <button type="button" className="kb-rail__item" key={id} data-rail={id} aria-label={label} aria-current={current(id)} disabled={!ready} onClick={open_}>
      {icon(id, name)}{extra}
      <span className="kb-rail__label" aria-hidden="true">{id === 'explore' ? <Face look={look} size={22}/> : <Icon name={name}/>}{label}{hint && <span className="kb-rail__hint">{hint}</span>}</span>
    </button>;
  return <>
    {createPortal(<>
      <div className="sb-brand">
        <Wordmark/>
        <button type="button" className="ib" {...hook('notifications')} aria-label={news} data-tip={news} data-tip-pos="below"
          aria-current={current('notifications')} disabled={!ready} onClick={() => go('notifications')}>
          <Icon name="bell"/>{unread > 0 && <span className="kb-badge" aria-hidden="true"/>}
        </button>
        <button type="button" className={'ib' + (open ? ' kb-find' : '')} aria-label="Search or ask ⌘K" data-tip={'Search or ask ' + keys('K')} data-tip-pos="below"
          disabled={!ready} onClick={event => { event.currentTarget.focus({ preventScroll: true }); find(); }}><Icon name="search"/></button>
        <button type="button" className="ib sb-fold" data-act={open ? 'side-toggle' : undefined} aria-expanded={open} aria-label="Collapse panel"
          data-tip={'Collapse ' + keys('\\')} data-tip-pos="below" onClick={toggle}><Icon name="panel-left"/></button>
      </div>
      <button type="button" className="sb-new" {...hook('chats')} aria-current={current('chats')} disabled={!ready} onClick={() => go('chats')}>
        <Icon name="square-pen"/>New chat<kbd aria-hidden="true">{keys('N')}</kbd>
      </button>
      <nav className="sb-nav" aria-label="Sections">
        {sections.map(([id, name, label]) => {
          const n = counts[id];
          const row = <button type="button" className="sb-row" key={id} {...hook(id)} aria-current={current(id)} disabled={!ready} onClick={() => go(id)}>
            {icon(id, name)}<span className="t">{label}</span>
            {id === 'materials' && adding && <span className="sb-live" title="Adding materials"><AnimalLoader size="icon"/></span>}
            {n !== undefined && <span className={id === 'study' ? 'due' : 'n'} title={id === 'study' ? n + ' ready' : id === 'explore' ? n + ' new' : undefined}>{n}</span>}
          </button>;
          // Inside Explore its icon is the agent itself, so pressing it opens the look. From anywhere else it is the way there.
          return id === 'explore' ? <div className="fc-own" key={id}>{row}{s === id && <FaceSpot/>}</div> : row;
        })}
      </nav>
      <div className="sb-rule"/>
    </>, hosts.top)}
    {createPortal(<>
      {s !== 'explore' && <FindCard ready={ready} live={live}/>}
      <Vault ready={ready} open={open}/>
    </>, hosts.foot)}
    {!open && createPortal(<>
      <div className="kb-lights" aria-hidden="true"/>
      <button type="button" className="ib sb-fold" data-act="side-toggle" aria-expanded={false} aria-label="Open panel" onClick={toggle}><Icon name="panel-left"/></button>
      <nav className="kb-rail" aria-label="Sections">
        <button type="button" className="kb-rail__item sb-new" aria-label="New chat" disabled={!ready} onClick={() => go('chats')}><Icon name="square-pen"/>
          <span className="kb-rail__label" aria-hidden="true"><Icon name="square-pen"/>New chat<span className="kb-rail__hint">{keys('N')}</span></span></button>
        <button type="button" className="kb-rail__item kb-find" aria-label="Search or ask ⌘K" disabled={!ready}
          onClick={event => { event.currentTarget.focus({ preventScroll: true }); find(); }}><Icon name="search"/>
          <span className="kb-rail__label" aria-hidden="true"><Icon name="search"/>Search or ask<span className="kb-rail__hint">{keys('K')}</span></span></button>
        <span className="sb-rule"/>
        {mini('chats', 'message-circle', 'Chats', undefined, waiting && <span className="kb-wait"/>, () => go('chats', { c: lastChat }))}
        {sections.map(([id, name, label]) => mini(id, name, label, id === 'study' && counts.study ? counts.study + ' ready' : counts[id],
          (id === 'materials' && adding) && <span className="sb-live"><AnimalLoader size="icon"/></span>))}
        {mini('notifications', 'bell', 'Notifications', unread ? unread + ' new' : undefined, unread > 0 && <span className="kb-badge"/>)}
        <span className="kb-rail__sp"/>
        {mini('settings', 'settings', 'Settings', keys(','))}
      </nav>
    </>, hosts.mini)}
  </>;
}
