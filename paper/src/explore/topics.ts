import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { archiveConversation, deleteArchivedConversation, readConversation } from '../chats/model';
import { get, invalidate, report, send, toast, useData } from '../core';
import type { KbAsidePaper, KbCanvasBlock, KbExploreCall, KbExploreOverview, KbFinding, KbFunnelRun, KbTopic, KbTopicChat, KbTopicNext, KbTopicNote, KbTopicPage, KbTopicPapers, KbTopicSort, KbTopicSorting, KbTopicUpdate } from '../types';
import { libraryKey, openLibrary, subscribeLibrary } from '../shared/library';
import { topicsOf } from './data';

export const topicPath = (id: string) => '/kb/explore/topics/' + encodeURIComponent(id);
const notePath = (topicId: string, noteId: string) => topicPath(topicId) + '/notes/' + encodeURIComponent(noteId);

export const useTopics = () => useData('explore:topics', () => topicsOf());
export const useArchived = () => useData('explore:topics:archived', () => topicsOf(true));
export const useOverview = () => useData('explore:overview', () => get<KbExploreOverview>('/kb/explore/overview'));
export const useTopic = (id: string) => useData('explore:topic:' + id, () => get<KbTopicPage>(topicPath(id)));

/** Every paper of a topic, those set aside included. The dossier and the search cards show different parts of it. */
export function useTopicPapers(id: string) {
  return useData('explore:topic-papers:' + id, async () => {
    const items: Array<KbFinding> = [];
    let cursor: string | undefined;
    do {
      const page: KbTopicPapers = await get(topicPath(id) + '/papers', { show: 'all', cursor, limit: 100 });
      items.push(...page.items);
      cursor = page.next_cursor && page.next_cursor !== cursor ? page.next_cursor : undefined;
    } while (cursor);
    return items;
  });
}

/** After anything that changes what a topic holds. */
export function refreshTopics() {
  for (const key of ['explore:topic', 'explore:overview', 'explore:results', 'explore:sorting:', 'explore:reports:']) {invalidate(key);}
}

export async function changeTopic(id: string, body: KbTopicUpdate) {
  const topic = await send<KbTopic>('PUT', topicPath(id), body);
  invalidate('explore:topic');
  return topic;
}
export async function archiveTopic(topic: KbTopic, leave?: () => void) {
  try {
    await changeTopic(topic.id, { archived: !topic.archived });
    if (topic.archived) {toast('«' + topic.title + '» is back in Topics', 'ok'); return;}
    leave?.();
    toast('«' + topic.title + '» is in the archive', 'ok', { label: 'Undo', onClick: async () => { await changeTopic(topic.id, { archived: false }); } });
  } catch (error) { report(error); }
}
export async function mergeTopic(from: string, into: string) {
  const topic = await send<KbTopic>('POST', topicPath(from) + '/merge', { into });
  refreshTopics();
  return topic;
}
/** The conversations go first: the topic is refused while one of them exists, so nothing is ever left without its topic. */
export async function deleteTopic(id: string) {
  const { chat_ids } = await get<KbTopicPage>(topicPath(id));
  for (const chatId of chat_ids) {
    const chat = await readConversation(chatId);
    if (chat.kind === 'redirect') {continue;}
    const entry = { ...chat.chat, archived: chat.archived };
    if (!chat.archived) {await archiveConversation(entry);}
    await deleteArchivedConversation(entry);
  }
  await send('DELETE', topicPath(id));
  invalidate('chats');
  refreshTopics();
}

/** The next papers of a topic: those that wait, else the search goes wider, else a new one with other words. */
export async function nextPapers(topicId: string) {
  const went = await send<KbTopicNext>('POST', topicPath(topicId) + '/next');
  invalidate('explore:run:' + went.run_id);
  refreshTopics();
  if (went.did === 'running') {toast('A search is at work here already.');}
}

const corrected = (run: KbFunnelRun) => { invalidate('explore:run:' + run.id); refreshTopics(); };
/** What the user changes in a search that is at work, in their words. */
export async function correctSearch(runId: string, text: string) {
  corrected(await send<KbFunnelRun>('POST', '/kb/explore/runs/' + encodeURIComponent(runId) + '/notes', { text }));
}
export async function dropCorrection(runId: string, noteId: string) {
  corrected(await send<KbFunnelRun>('DELETE', '/kb/explore/runs/' + encodeURIComponent(runId) + '/notes/' + encodeURIComponent(noteId)));
}

type NoteText = { kind: KbTopicNote['kind']; text: string; work_ids?: Array<string>; canvas?: KbCanvasBlock };
export async function addNote(topicId: string, body: NoteText) {
  await send<KbTopicNote>('POST', topicPath(topicId) + '/notes', body);
  invalidate('explore:topic:' + topicId);
}
/** Undo brings back the line as it was before. */
export async function changeNote(topicId: string, note: KbTopicNote, text: string) {
  const next = await send<KbTopicNote>('PUT', notePath(topicId, note.id), { text });
  invalidate('explore:topic:' + topicId);
  return next;
}
export async function restoreNote(topicId: string, noteId: string) {
  await send<KbTopicNote>('POST', notePath(topicId, noteId) + '/restore');
  invalidate('explore:topic:' + topicId);
}
export async function removeNote(topicId: string, note: KbTopicNote) {
  await send('DELETE', notePath(topicId, note.id));
  invalidate('explore:topic:' + topicId);
  toast('Line removed', 'info', { label: 'Undo', onClick: () => restoreNote(topicId, note.id) });
}

/** Every line comes back as it was, and no later night does the same again. */
export async function undoNight(topicId: string, nightId: string) {
  await send('POST', topicPath(topicId) + '/nights/' + encodeURIComponent(nightId) + '/undo');
  invalidate('explore:topic:' + topicId);
  toast('Put back as it was.', 'ok');
}

/** A paper set aside once may be offered again. Its trace is gone with that. */
export async function returnPaper(topicId: string, paper: KbAsidePaper) {
  await send('POST', topicPath(topicId) + '/aside/return', { work_id: paper.work_id });
  refreshTopics();
}

/** Papers without a decision. `advise` asks the specialist about those it has not advised on yet, which takes a while. */
export const sortingOf = (topicId: string, advise: boolean) => send<KbTopicSorting>('POST', topicPath(topicId) + '/sorting', { advise });
export async function sortPapers(topicId: string, body: KbTopicSort) {
  await send<KbExploreCall>('POST', topicPath(topicId) + '/sort', body);
  invalidate('explore:calls:' + body.chat_id);
  refreshTopics();
}

/** The conversation with a topic's specialist: the same one every time the topic is opened. */
export function useTopicChat(topicId: string) {
  const chat = useData('explore:chat:' + topicId, () => send<KbTopicChat>('POST', topicPath(topicId) + '/chat'), true);
  const [next, follow] = useState<string>();
  return { id: next ?? chat.data?.chat_id, error: chat.error, reload: chat.reload, moved: follow };
}

// Which conversation the agent's window shows. Only an opaque id is kept, so the talk is there after a restart.
const storageKey = 'paper.exploreChat';
function remembered() {
  try {
    const saved = localStorage.getItem(libraryKey(storageKey));
    return saved && /^[\w-]{1,128}$/.test(saved) ? saved : undefined;
  } catch { return undefined; }
}
let current = remembered();
let currentKey = libraryKey(storageKey);
const listeners = new Set<() => void>();
subscribeLibrary(() => {
  // Each library has its own conversation. While none is open, the last one stays.
  if (!openLibrary() || currentKey === libraryKey(storageKey)) {return;}
  currentKey = libraryKey(storageKey);
  current = remembered();
  listeners.forEach(tell => tell());
});
export const mainChat = {
  get: () => current,
  set(id: string | undefined) {
    if (id === current) {return;}
    current = id;
    listeners.forEach(tell => tell());
    try {
      if (id) {localStorage.setItem(currentKey, id);} else {localStorage.removeItem(currentKey);}
    } catch { /* Kept for this window. */ }
  },
  subscribe(tell: () => void) { listeners.add(tell); return () => { listeners.delete(tell); }; },
};
export function useMainChat() {
  const id = useSyncExternalStore(tell => mainChat.subscribe(tell), () => mainChat.get());
  const [error, fail] = useState<Error>();
  const [attempt, retry] = useState(0);
  useEffect(() => {
    if (id) {return;}
    let live = true;
    void send<KbTopicChat>('POST', '/kb/explore/chat').then(chat => { if (live) {fail(undefined); mainChat.set(chat.chat_id);} },
      (error_: unknown) => { if (live) {fail(error_ instanceof Error ? error_ : new Error('The agent is unavailable.'));} });
    return () => { live = false; };
  }, [id, attempt]);
  const renew = useCallback(() => { fail(undefined); mainChat.set(undefined); retry(n => n + 1); }, []);
  return { id, error, renew };
}
/** A clean window: the conversation stays in search, the next message begins another one. */
export function cleanWindow() {
  const before = mainChat.get();
  if (!before) {return;}
  mainChat.set(undefined);
  toast('The window is clean. Topics are where they were.', 'ok', { label: 'Undo', onClick: () => mainChat.set(before) });
}

const searching = (topic: KbTopic) => topic.state === 'searching';
/** Watches the topics that are searching, and says for a few seconds which of them has just brought papers. */
export function useSearching(topics: ReadonlyArray<KbTopic> | undefined, reload: () => void, finished: (topic: KbTopic) => void) {
  const active = topics?.some(searching) ?? false;
  useEffect(() => {
    if (!active) {return;}
    const timer = setTimeout(reload, 2500);
    return () => clearTimeout(timer);
  }, [active, topics, reload]);
  const before = useRef(new Set<string>());
  const done = useRef(finished);
  useEffect(() => { done.current = finished; }, [finished]);
  const [glad, cheer] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => {
    if (!topics) {return;}
    const over = topics.filter(topic => before.current.has(topic.id) && !searching(topic));
    before.current = new Set(topics.filter(searching).map(topic => topic.id));
    if (!over.length) {return;}
    refreshTopics();
    invalidate('explore:recent');
    over.forEach(topic => done.current(topic));
    const brought = over.filter(topic => topic.state === 'idle' && topic.counts.new).map(topic => topic.id);
    if (!brought.length) {return;}
    cheer(new Set(brought));
  }, [topics]);
  useEffect(() => {
    if (!glad.size) {return;}
    const timer = setTimeout(() => cheer(new Set()), 5200);
    return () => clearTimeout(timer);
  }, [glad]);
  return glad;
}

/** Days of silence after which a topic of a long list moves under «Quiet for weeks». */
const QUIET = 21;
export const lastTouched = (topic: KbTopic) => topic.asked_at ?? topic.active_at;
export const daysSince = (date: string) => Math.floor((Date.now() - Date.parse(date)) / 86_400_000);
const nothing: ReadonlySet<string> = new Set();
/** ``fresh`` keeps topics that had new papers in place while the user reads them: a list must not move under the pointer. */
export function sortTopics(topics: ReadonlyArray<KbTopic>, fresh = nothing) {
  const rank = (topic: KbTopic) => (topic.pinned ? 4 : 0) + (searching(topic) ? 2 : 0) + (topic.counts.new || fresh.has(topic.id) ? 1 : 0);
  return [...topics].sort((a, b) => rank(b) - rank(a) || Date.parse(b.active_at) - Date.parse(a.active_at));
}
export function splitTopics(topics: ReadonlyArray<KbTopic>, fresh = nothing) {
  const sorted = sortTopics(topics, fresh);
  const quiet = sorted.length > 6 ? sorted.filter(topic => !topic.pinned && !searching(topic) && !topic.counts.new && !fresh.has(topic.id) && daysSince(lastTouched(topic)) > QUIET) : [];
  return { open: sorted.filter(topic => !quiet.includes(topic)), quiet };
}
