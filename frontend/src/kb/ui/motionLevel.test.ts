import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { effectiveMotion, useMotionLevel, useReducedMotion, useStillIndicators } from './motionLevel';

const mediaEvents = new EventTarget();
const system = Object.assign(mediaEvents, {
  matches: false,
  addListener: (listener: EventListener) => mediaEvents.addEventListener('change', listener),
});

beforeEach(() => {
  system.matches = false;
  vi.stubGlobal('matchMedia', () => system);
});

afterEach(() => { vi.unstubAllGlobals(); });

describe('motion level', () => {
  it('the system setting caps the knob at calm; the knob can only take motion away', () => {
    expect(effectiveMotion('full', false)).toBe('full');
    expect(effectiveMotion('full', true)).toBe('calm');
    expect(effectiveMotion('calm', false)).toBe('calm');
    expect(effectiveMotion('off', false)).toBe('off');
    expect(effectiveMotion('off', true)).toBe('off');
  });

  it('follows html[data-motion]; indicators stop only when off or the system asks', async () => {
    delete document.documentElement.dataset.motion;
    const { result, unmount } = renderHook(() => ({ level: useMotionLevel(), reduced: useReducedMotion(), still: useStillIndicators() }));
    expect(result.current).toEqual({ level: 'full', reduced: false, still: false });
    await act(async () => { document.documentElement.dataset.motion = 'calm'; await Promise.resolve(); });
    expect(result.current).toEqual({ level: 'calm', reduced: true, still: false });
    await act(async () => { document.documentElement.dataset.motion = 'off'; await Promise.resolve(); });
    expect(result.current).toEqual({ level: 'off', reduced: true, still: true });
    unmount();
    delete document.documentElement.dataset.motion;
  });

  it('reflects changes to system Reduce Motion without remounting', () => {
    const { result } = renderHook(() => ({ level: useMotionLevel(), reduced: useReducedMotion(), still: useStillIndicators() }));
    expect(result.current).toEqual({ level: 'full', reduced: false, still: false });
    act(() => {
      system.matches = true;
      system.dispatchEvent(new Event('change'));
    });
    expect(result.current).toEqual({ level: 'calm', reduced: true, still: true });
    act(() => {
      system.matches = false;
      system.dispatchEvent(new Event('change'));
    });
    expect(result.current).toEqual({ level: 'full', reduced: false, still: false });
  });
});
