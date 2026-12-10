import { createPortal } from 'react-dom';
import type { PointerFeedback } from './pointerSelection';

/** Pure feedback for the selection marquee; it never intercepts a pointer. */
export function SelectionFeedback({ feedback }: { feedback: PointerFeedback | null }) {
  return feedback && typeof document !== 'undefined' ? createPortal(
    <div className="kb-selection-band" aria-hidden="true"
      style={{ left: feedback.x, top: feedback.y, width: feedback.width, height: feedback.height }} />,
    document.body,
  ) : null;
}
