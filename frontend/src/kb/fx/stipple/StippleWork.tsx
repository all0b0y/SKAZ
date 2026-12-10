import { useLayoutEffect, useRef, useState } from 'react';
import { useStillIndicators } from '../../ui/motionLevel';
import { FxCanvas } from '../FxCanvas';
import { mixRgb, rgba } from '../colors';
import { globeDots, ringDots } from './work';

/** One shared runtime. Completion is a short observed transition, never a replay of loaded history. */
function StippleWork({ shape, className = '', complete = false }: {
  shape: 'globe' | 'ring'; className?: string; complete?: boolean;
}) {
  const reduced = useStillIndicators();
  const completedAt = useRef<number | null>(null);
  const [completion, setCompletion] = useState({ complete, reduced, glow: false });
  if (completion.complete !== complete || completion.reduced !== reduced) {
    setCompletion({ complete, reduced, glow: complete && !completion.complete && !reduced });
  }
  const glow = completion.glow;
  useLayoutEffect(() => {
    if (!glow) {
      completedAt.current = null;
      return undefined;
    }
    completedAt.current = performance.now();
    const timer = window.setTimeout(() => setCompletion((state) => ({ ...state, glow: false })), 1000);
    return () => window.clearTimeout(timer);
  }, [glow]);
  return (
    <span className={`kb-stipwork kb-stipwork--${shape} ${className}`} aria-hidden="true"
      data-completion={complete ? (glow ? 'glow' : 'still') : undefined}
      data-stipple-globe={shape === 'globe' ? '' : undefined} data-stipple-ring={shape === 'ring' ? '' : undefined}>
      <FxCanvas className="kb-stipwork__canvas" dpr={1} active={!complete || glow}
        reduced={reduced || (complete && !glow)} redrawKey={`${complete}:${glow}`} stillT={1.5}
        onFrame={(ctx, w, h, t, _dt, colors) => {
          const age = complete
            ? (glow && completedAt.current !== null ? (performance.now() - completedAt.current) / 1000 : 1)
            : undefined;
          const dots = shape === 'globe' ? globeDots(w, h, t, age) : ringDots(w, h, t);
          for (const d of dots) {
            ctx.fillStyle = rgba(mixRgb(colors.ink, colors.accent, d.k), d.alpha);
            ctx.beginPath();
            ctx.arc(d.x, d.y, d.radius, 0, Math.PI * 2);
            ctx.fill();
          }
        }} />
    </span>
  );
}

/** Decorative; only the containing search card knows whether execution actually completed. */
export function StippleGlobe({ className, complete }: { className?: string; complete?: boolean }) {
  return <StippleWork shape="globe" className={className} complete={complete} />;
}

/** Mount only for a real in-flight operation. The parent's status words remain accessible. */
export function StippleRing({ className }: { className?: string }) {
  return <StippleWork shape="ring" className={className} />;
}
