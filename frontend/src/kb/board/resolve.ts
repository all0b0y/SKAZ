import { useLayoutEffect, useState, useSyncExternalStore } from 'react';
import { contrast, hueDistance, oklch, parseColor, toHex } from '../ui/color';
import type { Rgba } from '../ui/color';

function colorMeasurements() {
  let snapshot = new Map<string, Rgba | null>();
  const listeners = new Set<() => void>();
  return {
    read: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    update(colors: Map<string, Rgba | null>) {
      snapshot = colors;
      listeners.forEach((listener) => { listener(); });
    },
  };
}

/**
 * Resolves `--kb-*` colour tokens to real colours the way the app sees them: each token is painted
 * as a background on a hidden probe and read back with getComputedStyle (custom properties
 * themselves stay unresolved strings, and color-mix/light-dark only exist after cascade).
 * In jsdom nothing resolves: every value is null and the board shows «—».
 */
export function useResolvedColors(names: ReadonlyArray<string>): Map<string, Rgba | null> {
  const [measurements] = useState(colorMeasurements);
  const key = names.join('|');
  useLayoutEffect(() => {
    const root = document.createElement('div');
    root.style.cssText = 'position:absolute;width:0;height:0;overflow:hidden;visibility:hidden';
    document.body.append(root);
    const out = new Map<string, Rgba | null>();
    for (const name of key ? key.split('|') : []) {
      const probe = document.createElement('i');
      probe.style.backgroundColor = `var(${name})`;
      root.append(probe);
      out.set(name, parseColor(getComputedStyle(probe).backgroundColor));
    }
    root.remove();
    measurements.update(out);
  }, [key, measurements]);
  return useSyncExternalStore(measurements.subscribe, measurements.read);
}

export const fmtHex = (c: Rgba | null | undefined) => (c ? toHex(c) : '—');

export function ratio(fg: Rgba | null | undefined, bg: Rgba | null | undefined): number | null {
  return fg && bg ? contrast(fg, bg) : null;
}

export function lightness(c: Rgba | null | undefined): number | null {
  return c ? oklch(c).l : null;
}

export function hue(c: Rgba | null | undefined): number | null {
  return c ? oklch(c).h : null;
}

export { hueDistance };
