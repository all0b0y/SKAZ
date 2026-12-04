import { act, fireEvent } from '@testing-library/react';
import { vi } from 'vitest';

/** Activate deletion through the UI and allow its visible six-second Undo window to expire. */
export async function expireBatchDeletion(button: HTMLElement) {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  try {
    await act(async () => { fireEvent.click(button); });
    await act(async () => vi.advanceTimersByTimeAsync(6000));
  } finally { vi.useRealTimers(); }
}
