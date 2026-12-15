import { afterEach, expect, it, vi } from 'vitest';
import { loadPlaces, savePlaces } from './places';

afterEach(() => { vi.unstubAllGlobals(); });

it('keeps the graph usable if the browser denies IndexedDB access', async () => {
  vi.stubGlobal('indexedDB', { open: () => { throw new DOMException('Access denied', 'SecurityError'); } });
  await savePlaces('a', undefined, new Map([['p', {x: 1, y: 2}]]));
  expect(await loadPlaces('a')).toEqual(new Map());
});

it('never opens a shared cache before a library is selected', async () => {
  const open = vi.fn();
  vi.stubGlobal('indexedDB', {open});
  await savePlaces('', 'folder', new Map([['p', {x: 1, y: 2}]]));
  expect(await loadPlaces('', 'folder')).toEqual(new Map());
  expect(open).not.toHaveBeenCalled();
});
