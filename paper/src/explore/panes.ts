import { go } from '../core';

export type Pane = { kind: 'paper'; id: string } | { kind: 'dossier' };
// What was open beside each conversation, so a topic is found as it was left. `null`: the user closed it.
const left = new Map<string, Pane | null>();
export const paneOf = (topicId: string) => left.get(topicId);
export function keepPane(topicId: string, pane: Pane | null) {left.set(topicId, pane);}
/** Opens a paper in its topic from another page. */
export function openPaper(topicId: string, workId: string) {
  keepPane(topicId, { kind: 'paper', id: workId });
  go('explore', { t: topicId });
}
