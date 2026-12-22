import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { get, useData } from '../core';
import type { Section } from '../core';
import type { Stats as Materials } from '../materials/catalog';
import type { KbFindings, KbFunnelRun, KbStudyOverview } from '../types';
import type { Stats as Wiki } from '../wiki/data';
import { running } from '../explore/data';
import type { Recent } from '../explore/data';

/** The first screen paints before anything asks for the numbers beside the sections. */
function useSettled(ready: boolean) {
  const [settled, settle] = useState(false);
  useEffect(() => {
    if (!ready) {return;}
    const id = requestIdleCallback(() => settle(true), { timeout: 1500 });
    return () => cancelIdleCallback(id);
  }, [ready]);
  return ready && settled;
}

export type Counts = Partial<Record<Section, number>>;
/** The same requests and cache keys as the sections themselves, so opening one costs nothing extra. */
export function useCounts(ready: boolean, section: Section): Counts {
  const on = useSettled(ready);
  const materials = useData(on ? 'materials:paper:stats' : null, () => get<Materials>('/kb/paper/materials/stats'), true);
  const wiki = useData(on ? 'wiki:stats' : null, () => get<Wiki>('/kb/wiki/paper/stats'), true);
  const found = useData(on ? 'explore:results:count' : null, () => get<KbFindings>('/kb/explore/findings', { limit: 1 }), true);
  const study = useData(on ? 'study:overview' : null, () => get<KbStudyOverview>('/kb/study/overview'), true);
  // An agent or another program can change the library without a word to this window. Opening a section reads
  // its number again, before the page subscribes to the same request.
  const reloads = useRef<Partial<Record<Section, () => void>>>({});
  useLayoutEffect(() => {
    reloads.current = { materials: materials.reload, wiki: wiki.reload, explore: found.reload, study: study.reload };
  }, [materials.reload, wiki.reload, found.reload, study.reload]);
  useLayoutEffect(() => reloads.current[section]?.(), [section]);
  return {
    materials: materials.data?.total,
    wiki: wiki.data && Object.values(wiki.data.counts).reduce((sum, n) => sum + n, 0),
    explore: found.data?.origin_counts?.all || undefined,
    study: study.data?.ready || undefined,
  };
}

type Latest = { items: Array<Recent> };
/** The search the user started last, while it works or waits. Explore polls its own searches, so this
 * one watches only from the other sections. */
export function useLiveSearch(ready: boolean, watch: boolean) {
  const on = useSettled(ready);
  const latest = useData(on ? 'explore:recent:latest' : null,
    () => get<Latest>('/kb/paper/explore/searches', { limit: 1 }), true);
  const top = latest.data?.items[0];
  // An old paused search is not news. One that stops while the app watches it is.
  const [seen, remember] = useState<string>();
  if (top && running(top) && seen !== top.id) {remember(top.id);}
  const live = top && (running(top) || (top.state === 'paused' && seen === top.id)) ? top : undefined;
  const { data: run, error, reload } = useData(live ? 'explore:run:' + live.id : null,
    () => get<KbFunnelRun>('/kb/explore/runs/' + live?.id));
  const refresh = latest.reload;
  useEffect(() => {
    if (!watch || !run || error) {return;}
    if (!running(run)) {
      if (live && run.state !== live.state) {refresh();}
      return;
    }
    const timer = window.setTimeout(reload, 1500);
    return () => window.clearTimeout(timer);
  }, [watch, run, error, live, reload, refresh]);
  return live && { search: live, run: run?.id === live.id ? run : undefined };
}
