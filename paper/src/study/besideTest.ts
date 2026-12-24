import type { About } from '../chats/beside';
import type { KbStudyPart } from '../types';

// Which chat stood beside a test last. Only opaque ids are kept, and only for the latest tests.
const storageKey = 'paper.testChats';
const LIMIT = 60;
let kept: Array<[string, string]> | undefined;

function read(): Array<[string, string]> {
  if (kept) {return kept;}
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(storageKey) ?? '[]');
    kept = Array.isArray(saved) ? saved.flatMap((row: unknown) =>
      Array.isArray(row) && typeof row[0] === 'string' && typeof row[1] === 'string' ? [[row[0], row[1]]] : []) : [];
  } catch {kept = [];}
  return kept;
}

// A saved test keeps its page through retakes. Its block can be another one each time.
const testKey = (block: Pick<KbStudyPart, 'id' | 'save'>) => block.save.page_id ?? block.id;

/** The chat to show beside the test: the last one used for it, then the one that made it. */
export function chatFor(block: Pick<KbStudyPart, 'id' | 'save' | 'made_in'>): string | undefined {
  const key = testKey(block);
  return read().find(row => row[0] === key)?.[1] ?? block.made_in?.id;
}

export function keepChat(block: Pick<KbStudyPart, 'id' | 'save'>, chatId: string) {
  const key = testKey(block);
  kept = [[key, chatId] satisfies [string, string], ...read().filter(row => row[0] !== key)].slice(0, LIMIT);
  try {localStorage.setItem(storageKey, JSON.stringify(kept));} catch { /* Kept for this window. */ }
}

/** What the agent is told is open: one question, or the whole test once the results are on screen. */
export function aboutTest(block: KbStudyPart, index: number, results: boolean): About {
  const q = block.questions[index];
  if (results || !q) {
    return {key:block.id + ':results', label:'Your results', note:'every question', placeholder:'Ask about your mistakes…', studyId:block.id};
  }
  const open = !q.response?.checked && !block.result;
  const label = 'Question ' + (index + 1);
  return {
    key:block.id + ':' + q.id, label, studyId:block.id,
    note:open ? 'hints until you answer' : 'full explanation',
    placeholder:open ? 'Ask for a hint…' : 'Ask about this question…',
    selection:{kind:'study', message_id:block.message_id, block_id:block.id, items:[{id:q.id, label}], intent:'ask'},
  };
}
