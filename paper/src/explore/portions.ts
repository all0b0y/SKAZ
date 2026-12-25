import type { KbFinding, KbSearch } from '../types';
import { isAside, isOpen } from './decide';

/** Papers of one search that came to the screen together: one to start with and up to three beside it. */
export interface Portion { n: number; at?: string; papers: ReadonlyArray<KbFinding> }

/** Paper → the papers with the same idea, which are shown under it. Set aside ones are left out. */
export function foldedUnder(items: ReadonlyArray<KbFinding>) {
  const shown = new Set(items.map(item => item.work.id));
  const under = new Map<string, Array<KbFinding>>();
  for (const item of items) {
    if (!item.same_as || !shown.has(item.same_as) || isAside(item)) {continue;}
    under.set(item.same_as, [...under.get(item.same_as) ?? [], item]);
  }
  return under;
}

/** Papers that wait for a decision and have a place of their own. */
export function undecided(items: ReadonlyArray<KbFinding>) {
  const shown = new Set(items.map(item => item.work.id));
  return items.filter(item => isOpen(item) && !item.importing && !(item.same_as && shown.has(item.same_as)));
}

/** The first portion is there even when it is empty: the card of the search stands on it. A search of an earlier version has one. */
export function portionsOf(search: Pick<KbSearch, 'id'>, items: ReadonlyArray<KbFinding>): Array<Portion> {
  const shown = new Set(items.map(item => item.work.id));
  const own = items.filter(item => item.run_id === search.id && !(item.same_as && shown.has(item.same_as)));
  const last = Math.max(1, ...own.map(item => item.portion ?? 1));
  return Array.from({ length: last }, (_, i) => {
    const papers = own.filter(item => (item.portion ?? 1) === i + 1);
    return { n: i + 1, at: papers.find(item => item.brought_at)?.brought_at ?? undefined, papers };
  }).filter(portion => portion.n === 1 || portion.papers.length);
}
