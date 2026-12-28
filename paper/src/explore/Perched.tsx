import { useEffect, useRef, useState } from 'react';
import type { Doing } from '../chats/beside';
import { Face } from '../shared/face/Face';
import { chooseFace } from '../shared/face/looks';
import type { FaceLook, Mood } from '../shared/face/looks';

/** True while the user writes in the field this character stands on or above. */
export function useTyping() {
  const host = useRef<HTMLDivElement>(null);
  const [typing, set] = useState(false);
  useEffect(() => {
    const place = host.current?.closest<HTMLElement>('.ch, .x-hero');
    if (!place) {return;}
    const input = () => set(!!place.querySelector<HTMLTextAreaElement>('.cmp__field')?.value.trim());
    const off = () => set(false);
    place.addEventListener('input', input);
    place.addEventListener('focusout', off);
    return () => { place.removeEventListener('input', input); place.removeEventListener('focusout', off); };
  }, []);
  return [host, typing] as const;
}

/** The character on the edge of the message field. In a topic it is the topic's specialist. */
export function Perched({ look, topicId, doing, mood }: { look: FaceLook; topicId?: string; doing: Doing; mood: Mood }) {
  const [host, typing] = useTyping();
  return <div ref={host} className="x-perch"><button type="button" aria-label="Change the character" title="Change the character" onClick={() => chooseFace(topicId)}><Face look={look} size={62} mood={doing === 'idle' ? typing && mood === 'idle' ? 'listen' : mood : doing}/></button></div>;
}
