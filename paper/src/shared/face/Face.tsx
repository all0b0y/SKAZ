import { memo, useEffect, useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import { useLook } from '../../core';
import { mountFace } from './engine';
import { angles, chooseFace, eyeColour, eyeSizes, mainFace, outline, profileOf, rgb, tint } from './looks';
import type { FaceLook, Mood } from './looks';
import './face.css';

export const useMainFace = () => useSyncExternalStore(tell => mainFace.subscribe(tell), () => mainFace.get());

type Props = {
  look: FaceLook;
  size: number;
  mood?: Mood;
  /** An icon that blinks. Without it a small character is still. */
  live?: boolean;
  /** It gathers from cells when it appears. */
  born?: boolean;
  className?: string;
};

/** A character on the page. It is decoration: what it shows is also said in words beside it. */
export const Face = memo(function Face({ look, size, mood = 'idle', live, born, className = '' }: Props) {
  const host = useRef<HTMLSpanElement>(null);
  const painter = useRef<ReturnType<typeof mountFace>>();
  const { theme, motion } = useLook();
  const state = { look, mood, dark: theme === 'dark', calm: motion === 'calm' };
  const latest = useRef(state);
  useLayoutEffect(() => { latest.current = state; });
  useLayoutEffect(() => {
    const node = host.current;
    if (!node) {return;}
    const face = mountFace(node, latest.current, { size, live, born });
    painter.current = face;
    return () => { face.remove(); painter.current = undefined; };
  }, [size, live, born]);
  useEffect(() => painter.current?.update(latest.current), [look, mood, theme, motion]);
  return <span ref={host} className={('fc ' + className).trim()} data-mood={mood} style={{ width: size, height: size }} aria-hidden="true"/>;
});

/** Lies over the small character of a row, so that the character can be changed right there. The rest of the row keeps its own action.
 * It is for the pointer: with the keyboard the same is in the topic's menu and in the title bar. */
export function FaceSpot({ topicId, name }: { topicId?: string; name?: string }) {
  return <button type="button" className="fc-spot" tabIndex={-1} aria-label={name ? 'Change the character of «' + name + '»' : 'Change the character'} title="Change the character"
    onClick={() => chooseFace(topicId)}/>;
}

/** A look as a still picture, for the pickers. */
export function Portrait({ look, size }: { look: FaceLook; size: number }) {
  const dark = useLook().theme === 'dark';
  const profile = profileOf(look.shape);
  const colour = tint(look.color, dark);
  const [rx, ry, gap] = eyeSizes[look.eyes];
  return <svg viewBox="-122 -122 244 244" width={size} height={size} aria-hidden="true">
    <path d={outline(angles.map((a, i) => [Math.cos(a) * 98 * (profile[i] ?? 1), Math.sin(a) * 98 * (profile[i] ?? 1)] as const))} fill={colour}/>
    {[-1, 1].map(side => <ellipse key={side} cx={side * gap} cy="-10" rx={rx} ry={ry} fill={eyeColour(rgb(colour))}/>)}
  </svg>;
}
