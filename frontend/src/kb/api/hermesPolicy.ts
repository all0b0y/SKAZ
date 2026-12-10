import type { KbFailure, KbMessage } from '../../api/kb/types.gen';

export const HERMES_FALLBACK_POLICY_UNAVAILABLE = 'HERMES_FALLBACK_POLICY_UNAVAILABLE' satisfies NonNullable<KbFailure['code']>;
export const HERMES_POLICY_UNAVAILABLE_TEXT = 'This version of Hermes can’t exclude disabled providers. Your request wasn’t sent.';

export function hermesPolicyRefusal(message: KbMessage): KbFailure | null {
  return message.state === 'failed' && message.failure?.code === HERMES_FALLBACK_POLICY_UNAVAILABLE
    ? message.failure : null;
}
