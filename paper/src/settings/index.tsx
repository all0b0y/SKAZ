import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { Icon, Side, go, useRoute } from '../core';
import { AnimalLoader } from '../shared/AnimalLoader';
import { about, navigation, sections } from './catalog';
import type { Tab } from './catalog';

import { elementTarget } from './controls';
import { navHTML, results } from './nav';

const Agents = lazy(() => import('./Agents'));
const Defaults = lazy(() => import('./Defaults'));
const Tools = lazy(() => import('./Tools'));
const Me = lazy(() => import('./Me'));
const Work = lazy(() => import('./Work'));
const Desktop = lazy(() => import('./Desktop'));

function Body({ tab }: { tab: Tab }) {
  switch (tab) {
    case 'ai': return <Agents/>;
    case 'models': return <Defaults/>;
    case 'skills': return <Tools/>;
    case 'me': return <Me/>;
    case 'conn': case 'rec': case 'language': case 'wiki': case 'search': return <Work tab={tab}/>;
    default: return <Desktop tab={tab}/>;
  }
}

function openSection(section: Tab, id?: string) {
  go('settings', { tab: section, row: id, tt: id === 'installed' || id === 'humanizer' ? 'skills' : undefined });
}

function Navigation({ tab, row }: { tab: Tab; row?: string }) {
  const [query, setQuery] = useState('');
  const showResults = query.trim().length > 0;
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!showResults) {return;}
    list.current?.querySelectorAll<HTMLButtonElement>('.set-hit').forEach(button => {
      if (button.dataset.row === row) {button.setAttribute('aria-current','true');}
      else {button.removeAttribute('aria-current');}
    });
  }, [showResults, query, row]);
  return <Side>
    <div className="sd-head"><h2>Settings</h2></div>
    <label className="field sd-search"><Icon name="search"/><input type="search" placeholder="Search settings" aria-label="Search settings"
      id="set-q" autoComplete="off" value={query} onChange={e => setQuery(e.target.value)}
      onKeyDown={e => {
        if (e.key === 'Escape') { e.stopPropagation(); setQuery(''); }
        if (e.key === 'Enter') {list.current?.querySelector<HTMLButtonElement>('.set-hit')?.click();}
      }}/></label>
    <div className="sd-list" id="set-nav" ref={list} onClick={e => {
      if (!elementTarget(e.target)) {return;}
      const button = e.target.closest<HTMLButtonElement>('button.sd-row');
      const section = sections.find(([id]) => id === (button?.dataset.v || button?.dataset.sec));
      if (section) {openSection(section[0],button?.dataset.row);}
    }} dangerouslySetInnerHTML={{__html:showResults ? results(query.trim()) : navHTML(tab)}}/>
  </Side>;
}

export default function Settings() {
  const { p } = useRoute();
  const [tab, title] = sections.find(([id]) => id === p.tab) ?? navigation[0].items[0];
  const body = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = body.current;
    if (!el) {return;}
    el.closest('.pg')?.scrollTo({ top: 0 });
    if (!p.row) {return;}
    const id = p.row;
    const match = () => {
      const row = el.querySelector<HTMLElement>('[data-row="' + CSS.escape(id) + '"]');
      if (!row) {return false;}
      row.scrollIntoView({ block: 'center' });
      row.dataset.hl = '';
      row.classList.add('flash');
      return true;
    };
    const observer = new MutationObserver(() => { if (match()) {observer.disconnect();} });
    if (!match()) {observer.observe(el, { subtree: true, childList: true, attributeFilter:['data-row'] });}
    return () => {
      observer.disconnect();
      el.querySelectorAll('[data-hl]').forEach(r => { r.removeAttribute('data-hl'); r.classList.remove('flash'); });
    };
  }, [tab, p.row]);
  return <>
    <Navigation tab={tab} row={p.row}/>
    <div className="pg"><div className="pg-in set-pg">
      <header className="set-head"><h1 className="pg-title">{title}</h1>{about[tab] && <p>{about[tab]}</p>}</header>
      <div id="set-body" ref={body}><Suspense fallback={<AnimalLoader size="panel" label="Loading settings…"/>}><Body tab={tab} key={tab}/></Suspense></div>
    </div></div>
  </>;
}
