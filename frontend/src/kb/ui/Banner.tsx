import type { ReactNode } from 'react';
export type BannerTone = 'warning' | 'progress' | 'error';

export interface BannerProps {
  tone: BannerTone;
  /** Short reason in plain words, bold. */
  title: string;
  /** What does not work now and what keeps working. */
  children?: ReactNode;
  /** Real progress 0..100 for `progress`; never invented. Omit when unknown. */
  progress?: number;
  progressLabel?: string;
  actions?: ReactNode;
}

export function Banner({ tone, title, children, progress, progressLabel, actions }: BannerProps) {
  const pct = progress === undefined ? undefined : Math.max(0, Math.min(100, Math.round(progress)));
  return (
    <div className={`kb-banner kb-banner--${tone}`} role={tone === 'error' ? 'alert' : 'status'} data-tone={tone}>
      <div className="kb-banner__body">
        <div className="kb-banner__text">
          <b>{title}</b>
          {children ? <> {children}</> : null}
        </div>
        {tone === 'progress' && pct !== undefined && (
          <div
            className="kb-progress kb-progress--wide"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={pct}
            aria-label={progressLabel ?? title}
          >
            <i style={{ width: `${pct}%` }} />
          </div>
        )}
        {actions && <div className="kb-banner__actions">{actions}</div>}
      </div>
    </div>
  );
}
