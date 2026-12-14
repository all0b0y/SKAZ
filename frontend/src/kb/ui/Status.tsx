import type { ReactNode } from 'react';
import { StippleRing } from '../fx/stipple/StippleWork';
import { Icon } from './Icon';
import type { IconName } from './Icon';

/** Only for a real wait (a request in flight). Never a fake progress indicator. */
export function Spinner({ label, size = 'md' }: { label: string; size?: 'sm' | 'md' }) {
  return (
    <span role="status" className={`kb-spinner-wrap kb-spinner-wrap--${size}`}>
      <StippleRing className="kb-spinner" />
      <span className="kb-visually-hidden">{label}</span>
    </span>
  );
}

export interface EmptyStateProps {
  icon: IconName;
  title: string;
  children?: ReactNode;
  action?: ReactNode;
  compact?: boolean;
  /** Opt in to the small «Dither · Connect» field above the icon (decorative; clicks grow links). */
  field?: boolean;
  /** Decorative art in the icon's (and the field's) place — the halftone drawing (stage 6, B11). */
  art?: ReactNode;
}

export function EmptyState({ icon, title, children, action, compact = false, field = false, art }: EmptyStateProps) {
  return (
    <div className={`kb-empty${compact ? ' kb-empty--compact' : ''}`}>
      {art ?? (
        <>
          {field && <div className="empty__art p50" data-perch="auto" data-size="15" data-cell="5" aria-hidden="true" />}
          <Icon name={icon} size={compact ? 18 : 22} className="kb-empty__icon" />
        </>
      )}
      <p className="kb-empty__title">{title}</p>
      {children && <p className="kb-empty__text">{children}</p>}
      {action && <div className="kb-empty__action">{action}</div>}
    </div>
  );
}
