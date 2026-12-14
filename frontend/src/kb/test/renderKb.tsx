import { render } from '@testing-library/react';
import { KbApp } from '../KbApp';
import { createServices } from '../state/context';
import type { KbBridge } from '../state/context';
import { PREFS_KEY, readPrefs } from '../state/prefs';
import type { Prefs } from '../state/prefs';
import type { CaptureFactory } from '../recording/capture';
import { createFakeBridge } from './fakeBridge';
import type { FakeWorld } from './fakeKb';

/** Render the whole new interface on a fake bridge over one world, with stored prefs seeded first. */
export function renderKb(options: {
  world?: FakeWorld; prefs?: Partial<Prefs>; capture?: CaptureFactory | null; bridge?: Partial<KbBridge>;
  /** Keep what the last render stored (a restart of the app), not a clean profile. */
  keepStorage?: boolean;
} = {}) {
  if (!options.keepStorage) {
    localStorage.clear();
  }
  localStorage.setItem(PREFS_KEY, JSON.stringify({ onboardingDone: true, ...options.prefs }));
  const fake = createFakeBridge(options.world);
  // Host methods a test adds (macOS privacy state, system audio support, …) on the same bridge object.
  if (options.bridge) {
    Object.assign(fake.bridge, options.bridge);
  }
  const services = createServices(fake.bridge, localStorage, { capture: options.capture ?? null });
  const view = render(<KbApp services={services} />);
  return { ...view, fake, services };
}

/** Keep the exact stored keys visible to tests, and verify that they decode to valid preferences. */
function isStoredPrefs(raw: unknown, parsed: Prefs): raw is Partial<Prefs> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { return false; }
  return Object.entries(parsed).every(([key, normalized]) => {
    const stored = Object.getOwnPropertyDescriptor(raw, key);
    return !stored || JSON.stringify(stored.value) === JSON.stringify(normalized);
  });
}

export function storedPrefs(): Partial<Prefs> {
  const raw: unknown = JSON.parse(localStorage.getItem(PREFS_KEY) ?? '{}');
  if (!isStoredPrefs(raw, readPrefs(localStorage))) { throw new Error('Invalid stored preferences in the fixture'); }
  return raw;
}

/** jsdom has no Paper stylesheet. The dock selects which of its two return buttons is visible. */
export function latestAnswerButton() {
  const dock = document.querySelector<HTMLElement>('.ch-dock[data-away=true]');
  const variant = dock?.dataset.compact === 'true' ? 'pill' : 'bar';
  return dock?.querySelector<HTMLButtonElement>(`button.cmp-latest--${variant}[aria-label="Back to latest answer"]`) ?? null;
}
