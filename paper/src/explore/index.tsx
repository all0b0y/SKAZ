import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BesideContext } from '../chats/beside';
import type { Beside, Hand } from '../chats/beside';
import { OwnChat } from '../chats';
import { get, go, Icon, invalidate, Popover, report, send, Side, toast, useData, useRoute } from '../core';
import { AnimalLoader } from '../shared/AnimalLoader';
import { useMainFace } from '../shared/face/Face';
import type { Mood } from '../shared/face/looks';
import { Figure, Strip } from '../shell/Strip';
import type { KbFunnelRun, KbFunnelStart, KbTopic } from '../types';
import { callCards, namedPapers } from './Calls';
import { useCalls, useFollow } from './callData';
import { useConsent } from './consent';
import { useWaiting } from './data';
import { useDecide } from './decide';
import { Entrance } from './Entrance';
import { usePaperChecks } from './ChatPapers';
import { FaceDialog } from './FaceDialog';
import { Outside } from './Outside';
import { Perched } from './Perched';
import { Report, reportCards, useReports } from './Report';
import { Topic } from './Topic';
import { TopicList } from './TopicList';
import { TopicMenu } from './TopicMenu';
import type { MenuAt } from './TopicMenu';
import { cleanWindow, mainChat, refreshTopics, useArchived, useMainChat, useSearching, useTopics } from './topics';
import { useWatchClock } from './Watch';
import './explore.css';

const LONGEST = 300;
const moveMain = (id: string) => mainChat.set(id);
const nobody: ReadonlyArray<KbTopic> = [];

/** A link to a search leads to its topic. A search that a chat made has none and opens beside the topics. */
function useRunTopic(run: string | undefined) {
  const { data, error } = useData(run ? 'explore:run:' + run : null, () => get<KbFunnelRun>('/kb/explore/runs/' + encodeURIComponent(run ?? '')));
  const topic = data?.id === run ? data?.topic_id : undefined;
  useEffect(() => { if (topic) {go('explore', { t: topic });} }, [topic]);
  return run && !error && (data?.id !== run || !!topic);
}

export default function Explore() {
  const route = useRoute();
  const { p } = route;
  const topics = useTopics();
  const archived = useArchived();
  const { allow, dialog } = useConsent();
  const main = useMainChat();
  const look = useMainFace();
  const [menu, openMenu] = useState<MenuAt>();
  const [dressing, dress] = useState<{ topicId?: string }>();
  const [folded, unfold] = useState<HTMLElement>();
  const [starting, begin] = useState(false);
  const [used, engage] = useState(false);
  const [entrance, atEntrance] = useState(true);
  const chatRun = p.tab === 'chat' ? p.run : undefined;
  const resolving = useRunTopic(chatRun ? undefined : p.run);
  const outside = p.tab === 'chat' || (!!p.run && !resolving);
  const checks = usePaperChecks();
  const waiting = (useWaiting().data ?? 0) + (checks.data?.length ?? 0);

  useEffect(() => {
    const choose = (event: WindowEventMap['paper:face']) => dress(event.detail);
    window.addEventListener('paper:face', choose);
    return () => window.removeEventListener('paper:face', choose);
  }, []);
  const here = useRef(route);
  useEffect(() => { here.current = route; }, [route]);
  const current = p.t;
  const glad = useSearching(topics.data, topics.reload, topic => {
    if (topic.id === here.current.p.t || !topic.counts.new) {return;}
    toast('«' + topic.title + '» has ' + topic.counts.new + (topic.counts.new === 1 ? ' new paper' : ' new papers'), 'ok', { label: 'Open', onClick: () => go('explore', { t: topic.id }) });
  });
  const all = topics.data ?? nobody;
  const topic = [...all, ...archived.data ?? nobody].find(row => row.id === current);
  const dressed = dressing?.topicId ? [...all, ...archived.data ?? nobody].find(row => row.id === dressing.topicId) : undefined;
  useWatchClock(topics.data);
  const mood: Mood = all.some(row => row.state === 'searching') ? 'search' : glad.size ? 'happy' : 'idle';

  /** One search. In a topic it continues that topic, elsewhere it begins one or joins the topic of the same request. */
  const search = useCallback(async (words: string, topicId?: string, pageId?: string) => {
    const query = words.trim();
    if (!query || starting) {return false;}
    if (query.length > LONGEST) {toast('Make it shorter: up to ' + LONGEST + ' characters.'); return false;}
    begin(true);
    const from = here.current;
    try {
      if (!await allow('Search for «' + query + '»')) {return false;}
      const body: KbFunnelStart = { query, channels: ['search'], topic_id: topicId, origin: pageId ? { kind: 'wiki_gap', page_id: pageId } : undefined };
      const run = await send<KbFunnelRun>('POST', '/kb/explore/runs', body);
      refreshTopics();
      invalidate('explore:recent');
      // The user may have moved on while the service was starting.
      if (!topicId && run.topic_id && here.current === from) {go('explore', { t: run.topic_id });}
      return true;
    } catch (error) { report(error); return false; }
    finally { begin(false); }
  }, [allow, starting]);
  const inTopic = useCallback((query: string) => search(query, current), [search, current]);
  const fromMain = useCallback((query: string) => search(query), [search]);
  const inMain = !current && !outside && !resolving;
  const { calls, stepped: follow } = useCalls(main.id);
  // Only a conversation that has begun tells its steps, so the window can be cleaned from here on.
  const stepped = useCallback((steps: string) => { atEntrance(false); follow(steps); }, [follow]);
  useFollow(calls, inMain);
  // Words written in the left menu go to the agent. Each link says them once, also when the window is drawn again.
  const words = p.a;
  const hand = useMemo<Hand | undefined>(() => words ? { key: words, take: () => { go('explore', {}); return Promise.resolve(words); } } : undefined, [words]);
  const sent = useRef('');
  useEffect(() => {
    if (!p.q || p.q === sent.current) {return;}
    sent.current = p.q;
    void search(p.q, undefined, p.p);
  }, [p.q, p.p, search]);
  useEffect(() => { if (p.c) {mainChat.set(p.c);} }, [p.c]);

  const reports = useReports(inMain ? main.id : undefined).data;
  const decide = useDecide(allow);
  const named = useMemo(() => namedPapers(calls), [calls]);
  const known = useMemo(() => [...topics.data ?? nobody, ...archived.data ?? nobody], [topics.data, archived.data]);
  const beside = useMemo<Beside>(() => ({
    focus: used, used: () => engage(true), open: id => mainChat.set(id), placeholder: 'What should we look into? Or ask about your topics…',
    cards: [...callCards(calls, known, allow), ...reportCards(reports, { topics: known, decide, allow })].sort((a, b) => a.at - b.at), stepped, hand, papers: named,
    find: { busy: starting, start: fromMain }, perch: doing => <Perched look={look} doing={doing} mood={mood}/>,
    empty: composer => <Entrance composer={composer} topics={topics.data} mood={mood} start={fromMain} shown={atEntrance} news={reports?.[0] && <Report report={reports[0]} topics={known} decide={decide} allow={allow}/>}/>,
  }), [used, starting, fromMain, look, mood, topics.data, known, calls, reports, decide, named, stepped, hand, allow]);
  const list = <TopicList topics={topics.data} archived={archived.data ?? nobody} current={current} glad={glad} menu={openMenu}/>;
  return <>
    <Side><div className="sd-list">{list}
      {topics.error && <button type="button" className="btn ghost sm" onClick={topics.reload}>{topics.error.message} · Retry</button>}
      {(waiting > 0 || outside) && <><div className="sd-group">Outside topics</div>
        <button type="button" className="sd-row" aria-current={outside || undefined} onClick={() => go('explore', { tab: 'chat' })}><Icon name="message-circle"/><span className="t">Found by chats</span>
          {waiting > 0 && <span className="n">{waiting}</span>}</button></>}
    </div></Side>
    <Strip section="explore" mood={mood} now={current ? topic?.title ?? 'Topic' : outside ? 'Found by chats' : undefined}
      meta={inMain && !!topics.data?.length && <Figure value={topics.data.length} one="topic"/>}>
      <button type="button" className="btn line sm x-folded" aria-haspopup="dialog" aria-expanded={!!folded} onClick={event => unfold(folded ? undefined : event.currentTarget)}>Topics<Icon name="chevron-down"/></button>
      {inMain && !entrance && <button type="button" className="btn line sm" onClick={cleanWindow}>Clean window</button>}
    </Strip>
    <div className="x-view">
      {current ? <Topic key={current} id={current} glad={glad.has(current)} allow={allow} start={inTopic} busy={starting} menu={openMenu} menuOpen={menu?.topic.id === current}/>
        : outside ? <Outside run={p.run} allow={allow}/>
          : resolving ? <AnimalLoader size="page" label="Opening the search…"/>
            : <BesideContext.Provider value={beside}>
              {main.id ? <OwnChat id={main.id} moved={moveMain} gone={main.renew}/> : main.error
                ? <div className="pg"><div className="pg-in"><div className="empty"><h3>Your agent didn’t open</h3><p>{main.error.message}</p><button type="button" className="btn line" onClick={main.renew}>Retry</button></div></div></div>
                : <AnimalLoader size="page" label="Opening your agent…"/>}
            </BesideContext.Provider>}
    </div>
    {folded && <Popover anchor={folded} align="end" className="x-topics" label="Topics" onClose={() => unfold(undefined)}><div onClick={() => unfold(undefined)}>{list}</div></Popover>}
    {menu && <TopicMenu key={menu.topic.id} at={{ ...menu, topic: [...all, ...archived.data ?? nobody].find(row => row.id === menu.topic.id) ?? menu.topic }} topics={all}
      current={menu.topic.id === current} allow={allow} close={() => openMenu(undefined)}/>}
    {dressing && (dressed || !dressing.topicId) && <FaceDialog key={dressing.topicId} topic={dressed} look={dressed?.face ?? look} close={() => dress(undefined)}/>}
    {dialog}
  </>;
}
