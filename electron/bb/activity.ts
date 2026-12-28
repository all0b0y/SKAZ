type Busy = () => boolean | Promise<boolean>;

/** Tracks when bb was last needed, so an idle runtime can be stopped without cutting off live work. */
export function createBbActivity(now: () => number = Date.now) {
  let last = now();
  let resumed = false;
  const probes = new Set<Busy>();
  return {
    touch(_reason: string): void { last = now(); },
    lastAt: () => last,
    /** A probe that throws counts as busy: stopping is the irreversible side. */
    addBusy(probe: Busy): () => void { probes.add(probe); return () => { probes.delete(probe); }; },
    async isBusy(): Promise<boolean> {
      for (const probe of probes) {
        try { if (await probe()) { return true; } } catch { return true; }
      }
      return false;
    },
    /** bb came back after an idle stop; the next send reports the wait as P38. */
    markResumed(): void { resumed = true; },
    clearResumed(): void { resumed = false; },
    takeResumed(): boolean { const value = resumed; resumed = false; return value; },
  };
}

export type BbActivity = ReturnType<typeof createBbActivity>;
export const bbActivity: BbActivity = createBbActivity();
