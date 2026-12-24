import type { KbStudyPart } from '../types';

type Part = Pick<KbStudyPart, 'id' | 'kind' | 'save'>;

/** Where a chat's Study note opens: a saved test starts like one on the shelf, a saved deck shows its
 * page, a deck or test that is not on the shelf opens as it is. */
export function studyRoute(part: Part): {block: string} | {test: string} | {d: string} {
  const page = part.save.page_id;
  if (!page) {return {block: part.id};}
  return part.kind === 'test' ? {test: page} : {d: page};
}

/** The chat card's main action: start the test or a pass through the cards right away. A test opens
 * with the chat it was started from beside it. */
export function studyStart(part: Part, chatId?: string) {
  const page = part.save.page_id;
  const beside = chatId && part.kind === 'test' ? {c: chatId} : {};
  if (!page) {return {block: part.id, ...beside};}
  return part.kind === 'test' ? {test: page, ...beside} : {cards: page};
}
