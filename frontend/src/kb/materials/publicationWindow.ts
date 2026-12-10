// N7-5 for the library (decision N7 #7): the materials list can be narrowed to a publication window.
// The window is whole years, shown as "Looking at 2024–2026" like the chat's time window; the backend
// answers from real publication dates and lists materials whose date is unknown separately.
import { useEffect, useState } from 'react';
import type { KbPublicationIndexBatch } from '../../api/kb/types.gen';
import { errorText } from '../api/client';
import { useMarksClients } from '../material/marksClients';

export interface YearWindow { from: number; to: number }

export const windowDates = (w: YearWindow) => ({ from_date: `${w.from}-01-01`, to_date: `${w.to}-12-31`, unknown: 'separate' as const });

/** "Last 3 years" ending this year. */
export const lastYears = (years: number, now = new Date().getFullYear()): YearWindow => ({ from: now - years + 1, to: now });

type DateIndexState = { key: string; load: 'loading' | 'ready' | 'error'; checked: number; error?: string };

/** Resolve previously unseen dates in resumable batches; never collect a library of IDs in the renderer. */
export function usePublicationIndex(key: string | null) {
  const { freshness } = useMarksClients();
  const [attempt, retry] = useState(0);
  const [state, setState] = useState<DateIndexState>();
  useEffect(() => {
    if (key === null) { setState(undefined); return undefined; }
    let live = true;
    let checked = 0;
    setState({ key, load: 'loading', checked });
    (async () => {
      let cursor: string | null = null;
      do {
        const batch: KbPublicationIndexBatch = await freshness.prepare_index({ after_id: cursor, limit: 32 });
        if (!live) { return; }
        checked += batch.checked;
        if (batch.next_id && cursor && batch.next_id <= cursor) { throw new Error('Publication check did not advance.'); }
        cursor = batch.next_id ?? null;
        setState({ key, load: cursor ? 'loading' : 'ready', checked });
      } while (cursor);
    })().catch((error: unknown) => { if (live) { setState({ key, load: 'error', checked, error: errorText(error) }); } });
    return () => { live = false; };
  }, [freshness, key, attempt]);
  return { state: key && state?.key === key ? state : undefined, retry: () => retry((n) => n + 1) };
}
