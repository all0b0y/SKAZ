import { useState } from 'react';
import { go, Icon } from '../core';
import { AnimalLoader } from '../shared/AnimalLoader';
import { Face, useMainFace } from '../shared/face/Face';
import { running } from '../explore/data';
import { brief } from '../explore/progress';
import type { useLiveSearch } from './counts';

/** A word to the agent of Explore from any section. The conversation, and a search if one begins, belong to Explore. */
export function FindCard({ ready, live }: { ready: boolean; live: ReturnType<typeof useLiveSearch> }) {
  const [query, setQuery] = useState('');
  const look = useMainFace();
  const busy = live && running(live.run ?? live.search);
  const figure = busy && live.run ? brief(live.run) : undefined;
  return <form className="sb-find" role="search" aria-label="Your Explore agent" onSubmit={event => {
    event.preventDefault();
    const q = query.trim();
    setQuery('');
    go('explore', { a: q || undefined });
  }}>
    <label className="sb-find__f"><Face look={look} size={22} mood={busy ? 'search' : 'idle'}/>
      <input placeholder="Ask Explore…" aria-label="Ask Explore" autoComplete="off" maxLength={2000}
        disabled={!ready} value={query} onChange={event => setQuery(event.target.value)}/>
      <kbd aria-hidden="true">⏎</kbd>
    </label>
    {live && <button type="button" className="sb-find__run" onClick={() => go('explore', { run: live.search.id })}>
      {busy ? <AnimalLoader size="icon"/> : <Icon name="pause"/>}
      <span className="t">{busy ? 'Searching' : 'Paused'} «{live.search.query}»</span>
      {figure && <span className="n">{figure}</span>}
      <Icon name="chevron-right"/>
    </button>}
  </form>;
}
