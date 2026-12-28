import type { KbExploreOverview } from '../types';

export type Shown = KbExploreOverview['papers'][number];
/** The user has seen it, whatever they decided. The rest was only compared. */
export const wasShown = ({ state }: Shown) => state === 'shown' || state === 'added';

const midnight = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate());
export type Day = { key: string; label: string; brought: number; added: number };
/** The last seven days, today last. */
export function lastDays(papers: ReadonlyArray<Shown>, now = new Date()): Array<Day> {
  const today = midnight(now);
  return Array.from({ length: 7 }, (_, i) => {
    const day = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 6 + i);
    const of = papers.filter(paper => wasShown(paper) && +midnight(new Date(paper.found_at)) === +day);
    return { key: day.toDateString(), label: i === 6 ? 'Today' : day.toLocaleDateString('en-US', { weekday: 'short' }),
      brought: of.length, added: of.filter(paper => paper.state === 'added').length };
  });
}

export type YearColumn = { label: string; shown: Array<Shown>; compared: number };
const COLUMNS = 6;
/** Six columns up to the newest year. Everything older stands in the first one. */
export function yearColumns(papers: ReadonlyArray<Shown>, topicId?: string): Array<YearColumn> {
  const dated = papers.filter((paper): paper is Shown & { year: number } => paper.year !== null);
  if (!dated.length) {return [];}
  const last = Math.max(...dated.map(paper => paper.year));
  const first = Math.max(last - COLUMNS + 1, Math.min(...dated.map(paper => paper.year)));
  return Array.from({ length: last - first + 1 }, (_, i) => {
    const year = first + i;
    const older = i === 0 && dated.some(paper => paper.year < first);
    const of = dated.filter(paper => (older ? paper.year <= year : paper.year === year));
    return { label: older ? '≤ ' + year : String(year), shown: of.filter(wasShown),
      compared: of.filter(paper => !wasShown(paper) && (!topicId || paper.topic_id === topicId)).length };
  });
}
