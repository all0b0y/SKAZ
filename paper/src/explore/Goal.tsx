import { useState } from 'react';
import { Icon } from '../core';

// The page and an open search place the field differently. Words typed in one are still there in the other.
let draft = '';

type Props = {
  /** Words that came with the link here. */
  text?: string;
  busy: boolean;
  run: (query: string) => void;
  /** Given while the search on screen is working: the send button stops it, as in a chat. */
  pause?: () => void;
};

/** What the agent should look for. */
export function Goal({ text, busy, run, pause }: Props) {
  const [value, set] = useState(text ?? draft);
  function change(next: string) {
    draft = next;
    set(next);
  }
  const query = value.trim();
  return <form className="x-search" role="search" onSubmit={event => {
    event.preventDefault();
    if (query) {run(query);}
    else {event.currentTarget.querySelector('input')?.focus();}
  }}>
    <span className="x-search__k" aria-hidden="true"><Icon name="compass"/></span>
    <input type="search" name="q" placeholder="Find new sources about…" aria-label="Find new sources about" autoComplete="off" maxLength={300}
      value={value} onChange={event => change(event.target.value)}/>
    {pause && !query ? <button className="x-go" type="button" aria-label="Pause the search" title="Pause the search" onClick={pause}><Icon name="pause"/></button>
      : <button className="x-go" type="submit" aria-label="Search" title="Search" disabled={busy} data-on={!!query || undefined}><Icon name="arrow-up"/></button>}
  </form>;
}

/** The search has started: the field is free for the next goal. */
export function clearGoal() { draft = ''; }
