import { useLayoutEffect, useRef } from 'react';
import type { RefObject } from 'react';
import { useServices } from '../state/context';
import { useMotionLevel, useStillIndicators } from '../ui/motionLevel';
import { springEasing } from '../ui/ActiveTab';
import { useTabInput } from '../shell/chatTabs041/useTabMotion';
import { NEW_CHAT_KEY, sideChats, switchDir } from './sideOrder';

/** The thread rises this far (× direction) as it comes (decision 25 «content follows the direction»). */
export const FOLLOW_PX = 12;
export const FOLLOW_DELAY_MS = 60;
export const TITLE_FADE_MS = 160;
export const TITLE_DELAY_MS = 40;
/**
 * The thread's spring: SPRING_LARGE's parameters (visualDuration 0.32, no bounce) through the mock's
 * spring (`springEasing`, ω = 6.6 / vd), played by the Web Animations API. Same parameters, not the
 * same curve as motion's SPRING_LARGE — the mock's feel is the approved one (FIX1 R9).
 */
const THREAD_SPRING = springEasing(0.32, 0);

/**
 * The conversation follows pointer navigation by 12 px, horizontally for the tab strip and
 * vertically for the sidebar. Keyboard navigation is immediate. First-message promotion keeps
 * the empty view's existing transition.
 */
export function useFollowSwitch(currentId: string | null, hidden: boolean,
  thread: RefObject<HTMLElement | null>, title: RefObject<HTMLElement | null>) {
  const { chats } = useServices();
  const level = useMotionLevel();
  const input = useTabInput();
  const still = useStillIndicators();
  const before = useRef(currentId);
  const running = useRef<Array<Animation>>([]);

  useLayoutEffect(() => {
    const from = before.current;
    before.current = currentId;
    if (from === currentId) { return; }
    running.current.forEach((a) => a.cancel());
    running.current = [];
    if (hidden || still || input.current.keyboard) { return; }
    const state = chats.getState();
    if (from === null && currentId && state.chats[currentId]?.chat?.messages.length === 0) { return; }
    const t = thread.current;
    const h = title.current;
    const horizontal = input.current.strip;
    const dir = horizontal ? switchDir(state.openTabIds, from ?? NEW_CHAT_KEY, currentId ?? NEW_CHAT_KEY) : switchDir(sideChats(state.list).order, from, currentId);
    const played: Array<Animation> = [];
    if (t && typeof t.animate === 'function') {
      played.push(level === 'full'
        ? t.animate([{ opacity: 0, transform: `translate${horizontal ? 'X' : 'Y'}(${FOLLOW_PX * dir}px)` }, { opacity: 1, transform: 'none' }],
          { duration: THREAD_SPRING.duration, delay: horizontal ? 0 : FOLLOW_DELAY_MS, easing: THREAD_SPRING.easing, fill: 'backwards' })
        : t.animate([{ opacity: 0 }, { opacity: 1 }], { duration: TITLE_FADE_MS, easing: 'ease-out', fill: 'backwards' }));
    }
    if (h && typeof h.animate === 'function') {
      played.push(h.animate([{ opacity: 0 }, { opacity: 1 }],
        { duration: TITLE_FADE_MS, delay: level === 'full' ? TITLE_DELAY_MS : 0, easing: 'ease-out', fill: 'backwards' }));
    }
    running.current = played;
  }, [chats, currentId, hidden, level, still, input, thread, title]);

  useLayoutEffect(() => () => running.current.forEach((a) => a.cancel()), [level, still]);
}
