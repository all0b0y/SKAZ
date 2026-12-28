// Adapted from Magic UI, apps/www/registry/magicui/number-ticker.tsx
// https://github.com/magicuidesign/magicui (MIT, see MagicUI.LICENSE.md).
import { useEffect, useRef } from 'react';
import { animate, useInView, useMotionValue } from 'motion/react';
import { useReducedMotion } from '../ui/motionLevel';

export function NumberTicker({ value, duration = 900 }: { value: number; duration?: number }) {
  const ref = useRef<HTMLSpanElement>(null);
  const motionValue = useMotionValue(0);
  const still = useReducedMotion();
  const inView = useInView(ref, { once: true, margin: '0px', initial: typeof IntersectionObserver === 'undefined' });

  useEffect(() => {
    const span = ref.current;
    if (!span) { return; }
    span.textContent = String(value);
    if (!inView || still || document.hidden || !value || typeof IntersectionObserver === 'undefined') { return; }
    const unsubscribe = motionValue.on('change', (latest) => {
      span.textContent = String(Math.round(latest));
    });
    // blocks50.js uses a fixed cubic curve instead of a spring.
    motionValue.set(0);
    span.textContent = '0';
    const running = animate(motionValue, value, {
      duration: duration / 1000, ease: (k) => 1 - (1 - k) ** 3,
    });
    const finish = () => {
      running.stop();
      unsubscribe();
      span.textContent = String(value);
    };
    document.addEventListener('visibilitychange', finish, { once: true });
    return () => {
      document.removeEventListener('visibilitychange', finish);
      running.stop();
      unsubscribe();
    };
  }, [inView, motionValue, duration, still, value]);

  return <><span className="tnum" aria-hidden="true" ref={ref}>{value}</span>
    <span className="kb-visually-hidden">{value}</span></>;
}
