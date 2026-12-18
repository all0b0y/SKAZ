import type { KbStudyPart } from '../types';

type Part = Pick<KbStudyPart, 'id' | 'kind' | 'save'>;

/** Where a chat's Study note opens: a saved test starts like one on the shelf, a saved deck shows its
 * page, a deck or test that is not on the shelf opens as it is. */
export function studyRoute(part: Part): {block: string} | {test: string} | {d: string} {
  const page = part.save.page_id;
  if (!page) {return {block: part.id};}
  return part.kind === 'test' ? {test: page} : {d: page};
}

/** The chat card's main action: start the test or a pass through the cards right away. */
export function studyStart(part: Part): {block: string} | {test: string} | {cards: string} {
  const page = part.save.page_id;
  if (!page) {return {block: part.id};}
  return part.kind === 'test' ? {test: page} : {cards: page};
}
