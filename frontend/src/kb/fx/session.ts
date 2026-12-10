/**
 * Things that happen once per app session (one services object = one running app; tests get a fresh
 * one per render). Kept outside React state so a list that unmounts on a section switch and mounts
 * again remembers that its entrance already played (stage 5 rule: switching never replays it).
 */
/** The value kept under `id` for this session; `fresh` = it was created by this call. */
export function createSessionSlots<T extends WeakKey | number>() {
  const sessions = new WeakMap<WeakKey, Map<string, T>>();
  return (owner: WeakKey, id: string, init: () => T): { value: T; fresh: true } | { value: T; fresh: false } => {
    let slots = sessions.get(owner);
    if (!slots) { slots = new Map(); sessions.set(owner, slots); }
    const existing = slots.get(id);
    if (existing !== undefined) { return { value: existing, fresh: false }; }
    const value = init();
    slots.set(id, value);
    return { value, fresh: true };
  };
}

export const sessionSlot = createSessionSlots<number>();
