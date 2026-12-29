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

type Handler = (() => void) | null;
interface Reply { result: unknown; onsuccess: Handler }
interface Transaction { oncomplete: Handler; objectStore: () => object }
function reply(result: unknown) {
  const request: Reply = { result, onsuccess: null };
  queueMicrotask(() => request.onsuccess?.());
  return request;
}
const at = (x: number) => new Map([['p', { x, y: 0 }]]);
/** Just enough of IndexedDB for one store: it keeps values by their key and answers later, as a browser does. */
function memory() {
  const values = new Map<string, unknown>();
  const keys: Array<unknown> = [];
  const db = {
    close() {}, objectStoreNames: { contains: () => true }, createObjectStore() {},
    transaction() {
      const tx: Transaction = {
        oncomplete: null,
        objectStore: () => ({
          put(value: unknown, key: unknown) { keys.push(key); values.set(JSON.stringify(key), structuredClone(value)); return reply(undefined); },
          get: (key: unknown) => reply(values.get(JSON.stringify(key))),
        }),
      };
      queueMicrotask(() => queueMicrotask(() => tx.oncomplete?.()));
      return tx;
    },
  };
  vi.stubGlobal('indexedDB', { open: () => reply(db) });
  return keys;
}

it('keeps the places of materials and themes of one folder apart', async () => {
  const keys = memory();
  await savePlaces('lib', undefined, at(1), 'folder');
  await savePlaces('lib', 'f', at(2), 'theme');
  await savePlaces('lib', 'f', at(3), 'material');
  expect(await loadPlaces('lib', undefined, 'folder')).toEqual(at(1));
  expect(await loadPlaces('lib', 'f', 'theme')).toEqual(at(2));
  expect(await loadPlaces('lib', 'f', 'material')).toEqual(at(3));
  expect(await loadPlaces('lib', 'other', 'theme')).toEqual(new Map());
  expect(keys).toEqual([['lib', ''], ['lib', 'f'], ['lib', 'f', 'material']]);
});

it('starts the places anew once: the last version arranged folders without themes', async () => {
  const made: Array<string> = [];
  const upgrade = (stores: Array<string>) => {
    const request = {
      result: { close() {}, objectStoreNames: { contains: (name: string) => stores.includes(name) }, deleteObjectStore: (name: string) => { made.push('-' + name); }, createObjectStore: (name: string) => { made.push('+' + name); } },
      onupgradeneeded: null as Handler, onsuccess: null as Handler,
    };
    queueMicrotask(() => { request.onupgradeneeded?.(); });
    return request;
  };
  const open = vi.fn((_name: string, _version: number) => upgrade(['places']));
  vi.stubGlobal('indexedDB', { open });
  void loadPlaces('lib');
  await Promise.resolve(); await Promise.resolve();
  expect(open).toHaveBeenLastCalledWith('skaz-graph', 2);
  expect(made).toEqual(['-places', '+places']);
  open.mockImplementation(() => upgrade([]));
  void loadPlaces('lib');
  await Promise.resolve(); await Promise.resolve();
  expect(made).toEqual(['-places', '+places', '+places']);
});
