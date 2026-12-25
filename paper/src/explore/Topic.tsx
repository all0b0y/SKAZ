import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { askHere, BesideContext } from '../chats/beside';
import type { Beside, Card } from '../chats/beside';
import { OwnChat } from '../chats';
import { go, Icon, Popover, report, send, useLook } from '../core';
import { AnimalLoader } from '../shared/AnimalLoader';
import { Face, useMainFace } from '../shared/face/Face';
import { tint } from '../shared/face/looks';
import type { Mood } from '../shared/face/looks';
import { isPageHidden } from '../shared/visibility';
import type { KbTopicPage } from '../types';
import { callCards, HandNote } from './Calls';
import { useCalls, useHandoffs } from './callData';
import type { Allow } from './consent';
import { running } from './data';
import { findingPath, isAdded, isAside, isOpen, useDecide } from './decide';
import { DossierPane } from './DossierPane';
import { paperNames } from './names';
import { usePane } from './panes';
import { PaperPane } from './PaperPane';
import { Perched } from './Perched';
import { useQuestion } from './questions';
import { undecided } from './portions';
import { reveal, wasLed } from './reveal';
import { searchCards } from './SearchCard';
import { MANY, SortOffer, SortPane } from './SortPane';
import type { MenuAt } from './TopicMenu';
import { addNote, correctSearch, daysSince, lastTouched, refreshTopics, useTopic, useTopicChat, useTopicPapers } from './topics';
import { stopWatching, WatchChip, watched, watchTopic } from './Watch';

/** Below this width the pane lies over the conversation. */
const NARROW = 860;
const ROOMY = 1040;
const WITHOUT = ['/new'] as const;
const failed = (error: unknown) => { report(error); return false; };

/** Papers the user has had in front of them are no longer new. */
function useSeen(papers: ReturnType<typeof useTopicPapers>['data']) {
  const sent = useRef(new Set<string>());
  useEffect(() => {
    const fresh = papers?.filter(item => item.state === 'new' && !sent.current.has(item.id)) ?? [];
    if (!fresh.length) {return;}
    const timer = setTimeout(() => {
      if (isPageHidden()) {return;}
      fresh.forEach(item => sent.current.add(item.id));
      void (async () => {
        for (const item of fresh) {await send('POST', findingPath(item) + '/seen');}
        refreshTopics();
      })().catch(report);
    }, 1600);
    return () => clearTimeout(timer);
  }, [papers]);
}

/** Where the topic stopped, from its dossier. It needs no model and appears after a day away. */
function Recap({ page, ask }: { page: KbTopicPage; ask: ReturnType<typeof useQuestion> }) {
  const known = page.notes.filter(note => note.kind !== 'unclear').at(-1);
  const unclear = page.notes.find(note => note.kind === 'unclear');
  return <section className="x-recap" aria-label="Where you stopped"><span className="x-lbl">Where you stopped</span>
    {known && <p>{known.text}</p>}
    {unclear && <p><span className="mut">Still unclear:</span> {unclear.text}</p>}
    <div className="x-recap__a">{unclear && <button type="button" className="btn line sm" onClick={() => askHere(ask('unclear'))}>Go on with this</button>}</div>
  </section>;
}

type Props = { page: KbTopicPage; glad: boolean; allow: Allow; start: (query: string) => Promise<boolean>; busy: boolean; menu: (at: MenuAt) => void; menuOpen: boolean };
function Loaded({ page, glad, allow, start, busy, menu, menuOpen }: Props) {
  const { topic, searches, notes } = page;
  const chat = useTopicChat(topic.id);
  const papers = useTopicPapers(topic.id);
  const items = useMemo(() => papers.data ?? [], [papers.data]);
  const decide = useDecide(allow);
  const ask = useQuestion(topic);
  const { calls, stepped } = useCalls(chat.id);
  const { notes: handed, hand } = useHandoffs(topic.id);
  const look = useMainFace();
  const frame = useRef<HTMLDivElement>(null);
  const [pane, show] = usePane(topic.id);
  const [used, engage] = useState(false);
  const [list, showList] = useState<HTMLElement>();
  const [opened] = useState(() => ({ at: Date.now(), away: daysSince(lastTouched(topic)) >= 1 && notes.length > 0 }));
  useSeen(papers.data);
  const { theme, motion } = useLook();
  const colour = tint(topic.face.color, theme === 'dark');
  useLayoutEffect(() => {
    if (wasLed(topic.id) && motion === 'full' && frame.current) {return reveal(frame.current, colour);}
  }, [topic.id, motion, colour]);

  const open = useCallback((id: string) => { showList(undefined); show({ kind: 'paper', id }); }, [show]);
  // On a wide window the paper to start with is already open.
  const main = items.find(item => isOpen(item) && item.state === 'new')?.work.id;
  const greeted = useRef(pane !== undefined);
  useEffect(() => {
    if (greeted.current || !papers.data) {return;}
    greeted.current = true;
    if (main && (frame.current?.clientWidth ?? 0) > ROOMY) {show({ kind: 'paper', id: main });}
  }, [papers.data, main, show]);
  useEffect(() => {
    if (!pane) {return;}
    function key(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || document.querySelector('.scrim,.pop,.paper-selection') ||
        document.activeElement?.closest('input,textarea,[contenteditable=true]')) {return;}
      show(null);
    }
    document.addEventListener('keydown', key);
    return () => document.removeEventListener('keydown', key);
  }, [pane, show]);

  const shut = () => show(pane?.kind === 'paper' && pane.from ? { kind: 'sort' } : null);
  const paper = pane?.kind === 'paper' ? items.find(item => item.work.id === pane.id) : undefined;
  const kept = items.filter(item => !isAside(item));
  const working = searches.find(running);
  const mood: Mood = topic.state === 'searching' ? 'search' : glad ? 'happy' : 'idle';
  const cards: Array<Card> = searchCards({ topicId: topic.id, searches, items, current: paper?.work.id, decide, allow, open });
  cards.push(...callCards(calls, [topic], allow, searches));
  cards.sort((a, b) => a.at - b.at);
  // With a note the specialist itself begins.
  if (opened.away && !handed?.some(item => Date.parse(item.created_at) > opened.at - 60_000)) {cards.push({ key: 'recap', at: opened.at, node: <Recap page={page} ask={ask}/> });}
  const piled = undecided(items).length;
  // Papers left for later at the last sorting are not offered again until new ones come.
  const sorted = Math.max(0, ...(calls ?? []).filter(call => call.kind === 'sort' && call.state !== 'undone').map(call => Date.parse(call.created_at)));
  if (piled > MANY && items.some(item => Date.parse(item.brought_at ?? item.created_at) > sorted)) {cards.push({ key: 'sort', at: opened.at, node: <SortOffer waiting={piled} sort={() => show({ kind: 'sort' })}/> });}
  const names = useMemo(() => paperNames(items), [items]);
  const drawings = useMemo(() => new Set(notes.map(note => JSON.stringify(note.canvas?.components))), [notes]);
  const beside: Beside = {
    focus: used, used: () => engage(true), open: id => { if (id) {chat.moved(id);} },
    placeholder: 'Ask about this topic…', context: paper && { open_paper_id: paper.work.id }, cards, without: WITHOUT,
    stepped, hand, note: text => { const from = handed?.find(item => item.texts.includes(text)); return from && <HandNote key={text} topicId={topic.id} note={from} text={text}/>; },
    papers: { names, open }, find: { usual: topic.ask || topic.title, busy, start, correct: working && (text => correctSearch(working.id, text).then(() => true, failed)) }, dossier: () => show({ kind: 'dossier' }),
    sort: () => show({ kind: 'sort' }), watch: () => void (watched(topic) ? stopWatching(topic) : watchTopic(topic, allow)), chip: <WatchChip topic={topic} allow={allow}/>,
    drawings: { kept: block => drawings.has(JSON.stringify(block.components)), keep: block => addNote(topic.id, { kind: 'saved', text: block.title?.trim() || 'Explanation', canvas: block }) },
    perch: doing => <Perched look={topic.face} topicId={topic.id} doing={doing} mood={mood}/>,
  };
  return <div className="tp" ref={frame}><div className="tp-in" data-pane={paper ? 'paper' : pane && pane.kind !== 'paper' ? pane.kind : undefined}>
    <div className="tp-chat">
      <div className="tp-bar">
        <button type="button" className="x-back" aria-label="Back to your agent" onClick={() => go('explore')}><Icon name="arrow-left"/>Back to<Face look={look} size={24} live/></button>
        <span className="sp"/>
        <button type="button" className="btn ghost sm" aria-pressed={pane?.kind === 'dossier'} onClick={() => show(pane?.kind === 'dossier' ? null : { kind: 'dossier' })}><Icon name="book-open"/>Dossier</button>
        <button type="button" className="btn ghost sm" aria-haspopup="dialog" aria-expanded={!!list} disabled={!items.length} onClick={event => showList(list ? undefined : event.currentTarget)}>
          <Icon name="file-text"/>{kept.length} {kept.length === 1 ? 'paper' : 'papers'}</button>
        <button type="button" className="ib sm" aria-label="More" data-tip="More" data-tip-pos="below" aria-haspopup="menu" aria-expanded={menuOpen} onClick={event => menu({ topic, anchor: event.currentTarget })}><Icon name="ellipsis"/></button>
        {list && <Popover anchor={list} align="end" className="x-plist" label="Papers of this topic" onClose={() => showList(undefined)}>
          {items.map(item => <button type="button" className="mi" key={item.work.id} onClick={() => open(item.work.id)}>
            <Icon name={isAdded(item) ? 'check' : isAside(item) ? 'minus' : 'file-text'}/><span className="t">{item.work.title}</span><span className="n">{item.work.publication.year ?? ''}</span></button>)}
        </Popover>}
      </div>
      <BesideContext.Provider value={beside}>
        {chat.id ? <OwnChat id={chat.id} moved={chat.moved}/> : chat.error
          ? <div className="ch-col"><p role="alert">{chat.error.message}</p><button type="button" className="btn line" onClick={chat.reload}>Retry</button></div>
          : <AnimalLoader size="page" label="Opening the topic…"/>}
      </BesideContext.Provider>
    </div>
    {paper ? <section className="tp-pane" aria-label="Paper"><PaperPane item={paper} same={items.find(item => item.work.id === paper.same_as)} open={open} decide={decide} ask={ask} close={shut}
      asked={() => { if ((frame.current?.clientWidth ?? 0) <= NARROW) {show(null);} }}/></section>
      : pane?.kind === 'dossier' && <section className="tp-pane" aria-label="Dossier"><DossierPane page={page} papers={items} open={open} close={() => show(null)}/></section>}
    {pane?.kind === 'sort' && <section className="tp-pane" aria-label="Sort papers"><SortPane topicId={topic.id} chatId={chat.id} allow={allow} open={id => show({ kind: 'paper', id, from: 'sort' })} close={() => show(null)}/></section>}
    {papers.error && <p role="alert" className="tp-fail">{papers.error.message} <button type="button" className="btn line sm" onClick={papers.reload}>Retry</button></p>}
  </div></div>;
}

/** One topic: the conversation with its specialist on the left, a paper or the dossier on the right. */
export function Topic({ id, ...rest }: { id: string } & Omit<Props, 'page'>) {
  const { data, error, reload } = useTopic(id);
  if (data) {return <Loaded page={data} {...rest}/>;}
  return error ? <div className="pg"><div className="pg-in"><div className="empty"><h3>This topic isn’t here</h3><p>{error.message}</p>
    <button type="button" className="btn line" onClick={reload}>Retry</button> <button type="button" className="btn ghost" onClick={() => go('explore')}>Back to your agent</button></div></div></div>
    : <AnimalLoader size="page" label="Opening the topic…"/>;
}
