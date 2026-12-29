import type { Point } from './islands';
import type { By } from './atlas';

export type Places = ReadonlyMap<string, Point>;

const STORE = 'places';

function isMap(value: unknown): value is ReadonlyMap<unknown, unknown> {
  return Object.prototype.toString.call(value) === '[object Map]';
}

/** Persist only page ids and finite coordinates. A damaged cache can still seed healthy nodes. */
function coordinates(value: unknown): Places {
  const result = new Map<string, { x: number; y: number }>();
  if (!isMap(value)) { return result; }
  for (const [id, point] of value) {
    if (typeof id !== 'string' || !point || typeof point !== 'object' || !('x' in point) || !('y' in point)) { continue; }
    const { x, y } = point;
    if (typeof x === 'number' && typeof y === 'number' && Number.isFinite(x) && Number.isFinite(y)) {
      result.set(id, { x, y });
    }
  }
  return result;
}

function openDatabase(): Promise<IDBDatabase | null> {
  return new Promise((resolve) => {
    // Version 1 kept folders as heaps of pages without themes: such places cannot be continued.
    const request = indexedDB.open('skaz-graph', 2);
    let blocked = false;
    request.onupgradeneeded = () => {
      if (request.result.objectStoreNames.contains(STORE)) { request.result.deleteObjectStore(STORE); }
      request.result.createObjectStore(STORE);
    };
    request.onerror = () => resolve(null);
    request.onblocked = () => { blocked = true; resolve(null); };
    request.onsuccess = () => {
      if (blocked) { request.result.close(); }
      else { resolve(request.result); }
    };
  });
}

async function access(libraryId: string, folderId?: string, by?: By, places?: Places): Promise<Places | undefined> {
  if (!libraryId) { return; }
  let db: IDBDatabase | null = null;
  try {
    db = await openDatabase();
    if (!db) { return; }
    const key = [libraryId, folderId ?? ''];
    if (by === 'material') { key.push(by); }
    const tx = db.transaction(STORE, places ? 'readwrite' : 'readonly');
    const store = tx.objectStore(STORE);
    const request = places ? store.put(coordinates(places), key) : store.get(key);
    return await new Promise<Places | undefined>((resolve) => {
      tx.oncomplete = () => resolve(places ? undefined : coordinates(request.result));
      tx.onabort = () => resolve(undefined);
    });
  } catch {
    // Denied storage and exhausted quota must not prevent opening the graph.
    return;
  } finally {
    db?.close();
  }
}

export async function loadPlaces(libraryId: string, folderId?: string, by?: By): Promise<Places> {
  return await access(libraryId, folderId, by) ?? new Map();
}

export async function savePlaces(libraryId: string, folderId: string | undefined, places: Places, by?: By): Promise<void> {
  await access(libraryId, folderId, by, places);
}
