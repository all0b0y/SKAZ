import { useEffect, useLayoutEffect, useRef } from 'react';
import type { RefObject } from 'react';
import { REACH_DELAY_MS, REACH_SPRING, springEasing, TUCK_MS } from '../../ui/ActiveTab';
import { useMotionLevel, useStillIndicators } from '../../ui/motionLevel';

const small = springEasing(0.26, 0);
const reach = springEasing(REACH_SPRING.visualDuration, REACH_SPRING.bounce);
const open = 'inset(0 -12px 0 -12px)';
const tucked = 'inset(100% -12px 0 -12px)';
type TabBox = { left: number; top: number; width: number; el: HTMLElement };

function isElement(target: EventTarget | null): target is Element {
  return target !== null && Object.prototype.isPrototypeOf.call(Element.prototype, target);
}

/** Read the last input before React commits the selection, including clicks on the sidebar or a menu. */
export function useTabInput() {
  const input = useRef({ keyboard: false, strip: false });
  useEffect(() => {
    const remember = (event: Event) => {
      input.current = { keyboard: event.type === 'keydown', strip: isElement(event.target) && !!event.target.closest('.kb-chattabs, .kb-chattabs-menu') };
    };
    document.addEventListener('keydown', remember, true);
    document.addEventListener('pointerdown', remember, true);
    return () => {
      document.removeEventListener('keydown', remember, true);
      document.removeEventListener('pointerdown', remember, true);
    };
  }, []);
  return input;
}

/** All tabs in a close command leave in the same frame. Surviving DOM nodes retain focus and use one FLIP. */
export function useTabMotion(track: RefObject<HTMLDivElement | null>, items: RefObject<Map<string, HTMLDivElement>>,
  tabs: ReadonlyArray<{ id: string }>, active: string | null) {
  const last = useRef(new Map<string, TabBox>());
  const selected = useRef(active);
  const input = useTabInput();
  const level = useMotionLevel();
  const still = useStillIndicators();
  const animations = useRef(new Map<HTMLElement, Animation>());
  useLayoutEffect(() => {
    const host = track.current;
    if (!host) { return; }
    const before = last.current;
    const previouslySelected = selected.current;
    const boxes = new Map<string, TabBox>();
    items.current?.forEach((el, id) => boxes.set(id, { left: el.offsetLeft, top: el.offsetTop, width: el.offsetWidth, el }));
    last.current = boxes;
    selected.current = active;
    if (still || input.current.keyboard) {
      animations.current.forEach(animation => animation.cancel());
      return;
    }
    if (!before.size || !host.animate) { return; }
    const play = (el: HTMLElement, frames: Array<Keyframe>, timing: KeyframeAnimationOptions, clean?: () => void) => {
      animations.current.get(el)?.cancel();
      const animation = el.animate(frames, timing);
      animations.current.set(el, animation);
      const finish = () => {
        if (animations.current.get(el) === animation) { animations.current.delete(el); }
        clean?.();
      };
      animation.onfinish = finish;
      animation.oncancel = finish;
    };
    const full = level === 'full';
    let hasExits = false;
    for (const [id, box] of before) {
      if (boxes.has(id)) { continue; }
      // Move the detached visual into the track until its fade ends. The live tablist changes immediately.
      hasExits = true;
      const ghost = box.el;
      ghost.inert = true;
      ghost.setAttribute('aria-hidden', 'true');
      ghost.querySelectorAll('[id]').forEach(node => node.removeAttribute('id'));
      Object.assign(ghost.style, { position: 'absolute', pointerEvents: 'none', left: box.left + 'px', top: box.top + 'px', width: box.width + 'px' });
      host.append(ghost);
      play(ghost, full ? [{ opacity: 1, transform: 'none' }, { opacity: 0, transform: 'scale(.96)' }] : [{ opacity: 1 }, { opacity: 0 }],
        { duration: 140, easing: 'ease-out' }, () => ghost.remove());
    }
    for (const [id, box] of boxes) {
      const old = before.get(id);
      if (!old) {
        play(box.el, full ? [{ opacity: 0, transform: 'scale(.96)' }, { opacity: 1, transform: 'none' }] : [{ opacity: 0 }, { opacity: 1 }],
          full ? small : { duration: 160 });
      } else if (full && old.left !== box.left) {
        play(box.el, [{ transform: 'translateX(' + (old.left - box.left) + 'px)' }, { transform: 'none' }],
          { ...small, delay: hasExits ? 140 : 0, fill: 'backwards' });
      }
    }
    if (previouslySelected === active) { return; }
    const oldFill = previouslySelected && boxes.get(previouslySelected)?.el.querySelector<HTMLElement>('.kb-chattabs__fill');
    const fill = active && boxes.get(active)?.el.querySelector<HTMLElement>('.kb-chattabs__fill');
    if (oldFill && full) { play(oldFill, [{ opacity: 1, clipPath: open }, { opacity: 1, clipPath: tucked }], { duration: TUCK_MS, easing: 'cubic-bezier(.4,0,1,1)' }); }
    if (fill) { play(fill, full ? [{ clipPath: tucked }, { clipPath: open }] : [{ opacity: 0 }, { opacity: 1 }],
      full ? { ...reach, delay: REACH_DELAY_MS, fill: 'backwards' } : { duration: 160 }); }
  }, [tabs, active, track, items, input, level, still]);
  useLayoutEffect(() => {
    const running = animations.current;
    if (still || level === 'calm') { running.forEach(a => a.cancel()); }
    return () => running.forEach(a => a.cancel());
  }, [level, still]);
  return input;
}
