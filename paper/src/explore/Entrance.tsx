import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { get, Icon, useData } from '../core';
import { Face, useMainFace } from '../shared/face/Face';
import type { Mood } from '../shared/face/looks';
import type { KbAreaMap, KbMentions, KbTopic } from '../types';
import { FaceDialog } from './FaceDialog';
import { Guests } from './GuestCanvas';
import { useTyping } from './Perched';
import { Numbers } from './Numbers';
import { useOverview } from './topics';

type Hint = { q: string; from: string; icon: string };
// Kept until SKAZ is closed: titles of the library do not go to the window's storage.
const declined = new Set<string>();
function useHints() {
  const map = useData('explore:map', () => get<KbAreaMap>('/kb/explore/map'), true);
  const mentions = useData('explore:hints', () => get<KbMentions>('/kb/paper/mentions', { limit: 4 }), true);
  const hints: Array<Hint> = [
    ...(map.data?.worth_closing ?? []).slice(0, 1).map(area => ({ q: area.name, from: area.gap_reason || 'An open question in your wiki', icon: 'lightbulb' })),
    ...(mentions.data?.chats ?? []).slice(0, 1).map(chat => ({ q: chat.title, from: 'You asked about it in a chat', icon: 'message-circle' })),
    ...(mentions.data?.pages ?? []).filter(page => page.kind === 'concept').map(page => ({ q: page.title, from: 'A page of your wiki', icon: 'book-open' })),
  ];
  return hints.filter((hint, i) => hint.q.length <= 300 && hints.findIndex(row => row.q === hint.q) === i);
}

type Props = { composer: ReactNode; topics: ReadonlyArray<KbTopic> | undefined; mood: Mood; start: (query: string) => Promise<boolean>; shown: (here: boolean) => void };
/** The agent before the first message: the character, its guests, the field, up to three suggestions and the numbers. */
export function Entrance({ composer, topics, mood, start, shown }: Props) {
  const look = useMainFace();
  const face = useRef<HTMLButtonElement>(null);
  const [typingHost, typing] = useTyping();
  const [choosing, choose] = useState(false);
  const [, hide] = useState(0);
  const overview = useOverview();
  const hints = useHints().filter(hint => !declined.has(hint.q)).slice(0, 3);
  useEffect(() => { shown(true); return () => shown(false); }, [shown]);
  return <div className="pg x-start"><div className="pg-in">
    <section className="x-hero">
      <Guests face={face} field={typingHost}/>
      <button type="button" ref={face} className="x-hero__f" aria-label="Change the character" title="Change the character" onClick={() => choose(true)}>
        <Face look={look} size={168} born mood={mood === 'idle' && typing ? 'listen' : mood}/></button>
      <div className="x-hero__c" ref={typingHost}>{composer}</div>
      {!!hints.length && <ul className="x-hints" aria-label="Suggestions">{hints.map(hint => <li key={hint.q}>
        <Icon name={hint.icon}/><button type="button" className="t" data-act="x-try" onClick={() => void start(hint.q)}><b>{hint.q}</b><small>{hint.from}</small></button>
        <button type="button" className="ib sm" aria-label={'Not interested in «' + hint.q + '»'} data-tip="Not interested" onClick={() => { declined.add(hint.q); hide(n => n + 1); }}><Icon name="x"/></button></li>)}</ul>}
      {topics?.length === 0 && <p className="t-meta x-hero__n">Write what to look for and press Find papers. The search becomes a topic with its own specialist.</p>}
    </section>
    {!!topics?.length && overview.data && <Numbers topics={topics} overview={overview.data}/>}
    {overview.error && <p role="alert">{overview.error.message} <button type="button" className="btn line sm" onClick={overview.reload}>Retry</button></p>}
  </div>{choosing && <FaceDialog look={look} close={() => choose(false)}/>}</div>;
}
