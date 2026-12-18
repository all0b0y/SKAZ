/** Unsent composer text, kept in memory per chat (`new` for New chat) until the app closes.
 * Never written to storage: a draft may hold anything the user pasted. */
const kept = new Map<string, unknown>();

export function keptDraft<T>(key: string): T | undefined {
  return kept.get(key) as T | undefined;
}

export function keepDraft(key: string, value: unknown, empty: boolean): void {
  if (empty) {kept.delete(key);}
  else {kept.set(key, value);}
}
