import { Icon } from '../core';
import { describeTransform } from './imageTransform';
import type { useImageTransform } from './imageTransform';

export function OrientationControls({ state, small = false, disabled = false, tipPos, onChange }: {
  state: ReturnType<typeof useImageTransform>;
  small?: boolean;
  disabled?: boolean;
  tipPos?: 'above' | 'below';
  onChange?: () => void;
}) {
  const cls = small ? 'r50-ib sm' : 'r50-ib';
  const pos = tipPos === 'below' ? 'below' : undefined;
  const run = (fn: () => void) => () => { fn(); onChange?.(); };
  const resetTip = state.isTransformed
    ? `Reset orientation (${describeTransform(state.transform)})`
    : 'Reset orientation';
  return <span className="f52__orient">
    <button type="button" className={cls} aria-label="Rotate left" data-tip="Rotate left" data-tip-pos={pos} disabled={disabled} onClick={run(state.rotateLeft)}><Icon name="rotate-ccw" /></button>
    <button type="button" className={cls} aria-label="Rotate right" data-tip="Rotate right" data-tip-pos={pos} disabled={disabled} onClick={run(state.rotateRight)}><Icon name="rotate-cw" /></button>
    <button type="button" className={cls} aria-label="Flip horizontal" data-tip="Flip horizontal" data-tip-pos={pos} aria-pressed={state.transform.flipX} disabled={disabled} onClick={run(state.flipX)}><Icon name="flip-horizontal-2" /></button>
    <button type="button" className={cls} aria-label="Flip vertical" data-tip="Flip vertical" data-tip-pos={pos} aria-pressed={state.transform.flipY} disabled={disabled} onClick={run(state.flipY)}><Icon name="flip-vertical-2" /></button>
    {state.isTransformed && <button type="button" className={cls} aria-label="Reset orientation" data-tip={resetTip} data-tip-pos={pos} disabled={disabled} onClick={run(state.reset)}><Icon name="undo-2" /></button>}
  </span>;
}
