import { useCallback, useEffect, useRef, useState } from 'react';
import type { Hand } from '../chats/beside';
import { get, go, invalidate, report, send, useData } from '../core';
import { isPageHidden } from '../shared/visibility';
import type { KbExploreCall, KbExploreCalls, KbTopicHandoff, KbTopicHandoffs, KbTopicHandoffTaken } from '../types';
import { lead } from './reveal';
import { refreshTopics, topicPath } from './topics';

const callPath = (id: string) => '/kb/explore/calls/' + encodeURIComponent(id);
const key = (chatId: string) => 'explore:calls:' + chatId;
const noteKey = (topicId: string) => 'explore:handoffs:' + topicId;

/** What the agent of a conversation did with topics. `steps` changes with every step of the answer on screen, so nothing is asked for in between. */
export function useCalls(chatId: string | undefined) {
  const [steps, stepped] = useState('');
  const { data } = useData(chatId ? key(chatId) : null, async () => (await get<KbExploreCalls>('/kb/explore/calls', { chat_id: chatId })).items);
  useEffect(() => {
    if (!chatId || !steps) {return;}
    invalidate(key(chatId));
    if (!steps.includes(':running')) {return;}
    // The step is written a moment after the agent begins it, and a copy may answer before its agent goes on.
    const timer = setInterval(() => { if (!isPageHidden()) {invalidate(key(chatId));} }, 1200);
    return () => clearInterval(timer);
  }, [chatId, steps]);
  // Papers the user kept are added one after another, without any answer on screen.
  const adding = !!data?.some(call => call.kind === 'sort' && call.state === 'running');
  useEffect(() => {
    if (!chatId || !adding) {return;}
    const timer = setTimeout(() => invalidate(key(chatId)), 1200);
    return () => clearTimeout(timer);
  }, [chatId, adding, data]);
  const mark = data?.map(call => call.id + call.state).join();
  const before = useRef<string>();
  useEffect(() => {
    if (mark === undefined) {return;}
    if (before.current !== undefined && before.current !== mark) {refreshTopics();}
    before.current = mark;
  }, [mark]);
  return { calls: data, stepped };
}

const changes = {
  undo: (id: string) => send<KbExploreCall>('POST', callPath(id) + '/undo'),
  save: (id: string) => send<KbExploreCall>('POST', callPath(id) + '/save'),
  run: (id: string) => send<KbExploreCall>('POST', callPath(id) + '/run'),
};
/** Undo, saving an answer and going on after the permission are the same kind of click: the step comes back changed. */
export async function changeCall(call: KbExploreCall, what: keyof typeof changes) {
  try {
    await changes[what](call.id);
    refreshTopics();
    if (call.kind === 'add' || call.kind === 'sort') {invalidate('materials');}
  } catch (error) { report(error); }
  finally { invalidate(key(call.chat_id)); }
}

/** Moves the screen has made or let pass. Coming back to the agent does not repeat them. */
const followed = new Set<string>();

/** The way into a topic with a note for its specialist, which then begins by itself. */
export async function goWithNote(chatId: string, topicId: string, text: string) {
  try {
    const move = await send<KbExploreCall>('POST', topicPath(topicId) + '/handoffs', { chat_id: chatId, text });
    followed.add(move.id);
    invalidate(key(chatId));
    invalidate(noteKey(topicId));
    lead(topicId);
    go('explore', { t: topicId });
  } catch (error) { report(error); }
}

/** The screen follows the agent once: a move that was missed is not made later. */
const JUST_NOW = 30_000;
export function useFollow(calls: ReadonlyArray<KbExploreCall> | undefined, here: boolean) {
  const move = calls?.filter(call => call.kind === 'open' && call.go && call.state === 'done').at(-1);
  useEffect(() => {
    if (!move?.topic_id || followed.has(move.id)) {return;}
    followed.add(move.id);
    if (!here || Date.now() - Date.parse(move.created_at) > JUST_NOW) {return;}
    invalidate(noteKey(move.topic_id));
    lead(move.topic_id);
    go('explore', { t: move.topic_id });
  }, [move, here]);
}

/** A note nobody came for is not sent weeks later, when the topic is opened for something else. */
const FRESH = 600_000;
/** Notes of the main agent in the conversation of a topic. A new one is handed to the specialist once, whatever window comes first. */
export function useHandoffs(topicId: string) {
  const [openedAt] = useState(Date.now);
  const { data } = useData(noteKey(topicId), async () => (await get<KbTopicHandoffs>(topicPath(topicId) + '/handoffs')).items);
  const next = data?.filter(note => note.waiting && Math.abs(openedAt - Date.parse(note.created_at)) < FRESH).at(-1)?.id;
  const take = useCallback(async () => {
    if (!next) {return;}
    try { return (await send<KbTopicHandoffTaken>('POST', callPath(next) + '/take')).text; }
    catch { return; /* Another window has it. */ }
    finally { invalidate(noteKey(topicId)); }
  }, [next, topicId]);
  const hand: Hand | undefined = next ? { key: next, take } : undefined;
  return { notes: data, hand };
}
export async function correctNote(topicId: string, note: KbTopicHandoff, text: string) {
  await send<KbExploreCall>('PUT', callPath(note.id) + '/note', { text });
  invalidate(noteKey(topicId));
}
