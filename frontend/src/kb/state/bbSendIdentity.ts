const PREFIX = 'skaz.bb.pending.';
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;

/** Persist the request ID before IPC. Only a digest, a UUID and the library ID survive a restart. */
export function createBbSendIdentity(storage: Storage | null, libraryId: () => string | null) {
  const active = new Map<string, string>();
  async function begin(slot: string, content: string) {
    const library = libraryId();
    const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify([slot, content])));
    const hash = Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('');
    const key = PREFIX + (library ?? '') + '.' + hash;
    let id = active.get(key);
    if (!id && library && storage) {
      try {
        const saved = storage.getItem(key);
        if (saved && UUID.test(saved)) { id = saved; }
      } catch { /* In-memory retries remain available when storage is disabled. */ }
    }
    id ??= crypto.randomUUID();
    active.set(key, id);
    if (library && storage) {
      try { storage.setItem(key, id); } catch { /* Use this window's pending request. */ }
    }
    return { id, finish() {
      active.delete(key);
      if (library && storage) {
        try { if (storage.getItem(key) === id) { storage.removeItem(key); } } catch { /* Storage was disabled. */ }
      }
    } };
  }
  return { begin };
}
