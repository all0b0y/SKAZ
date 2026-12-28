import { useEffect, useRef } from 'react';
import type { RefObject } from 'react';
import { useLook } from '../core';
import { setAttraction } from '../shared/face/engine';
import { mountGuests } from './guests';

/** The animals of SKAZ that come by. The character watches whoever is there. */
export function Guests({ face, field }: { face: RefObject<HTMLElement>; field: RefObject<HTMLElement> }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const { animals, zoo, theme, motion } = useLook();
  useEffect(() => {
    if (!animals || !canvas.current || !face.current) {return;}
    const guests = mountGuests(canvas.current, face.current, () => field.current?.querySelector('.cmp') ?? null, { zoo, dark: theme === 'dark', calm: motion === 'calm' });
    const release = setAttraction(() => guests.look());
    return () => { release(); guests.remove(); };
  }, [animals, zoo, theme, motion, face, field]);
  return <canvas ref={canvas} className="x-guests" aria-hidden="true"/>;
}
