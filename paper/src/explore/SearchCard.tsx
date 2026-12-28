import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { Card } from '../chats/beside';
import { get, Icon, invalidate, report, send, useData } from '../core';
import { AnimalLoader } from '../shared/AnimalLoader';
import type { KbFinding, KbFunnelRun, KbSearch } from '../types';
import type { Allow } from './consent';
import { running } from './data';
import type { DecisionChoice } from './data';
import { Decision, isAside } from './decide';
import type { Decide } from './decide';
import { titleHead } from './names';
import { KeyOffer } from './KeyOffer';
import { openPaper } from './panes';
import { foldedUnder, portionsOf } from './portions';
import type { Portion } from './portions';
import { arxivOnly, brief, enough, progress } from './progress';
import { Steps, Stopped } from './Steps';
import { dropCorrection, nextPapers, refreshTopics } from './topics';

const runPath = (id: string) => '/kb/explore/runs/' + encodeURIComponent(id);
const papers = (n: number) => n + (n === 1 ? ' paper' : ' papers');
const decided = 'You decided about every paper of this search.';
const kept = (n: number) => n === 1 ? 'one was new to you' : n + ' were new to you';

/** A search that works or waits is followed step by step. A finished one is told by its numbers until its steps are opened. */
function useProgress(search: KbSearch, opened: boolean) {
  const live = running(search) || search.state === 'paused' || search.state === 'error';
  const run = useFollowedRun(live || opened ? search.id : undefined, running(search));
  return live || opened ? run : undefined;
}
/** `expected`: the page still believes that it runs, so its end is news for the topics. */
export function useFollowedRun(id: string | undefined, expected = false) {
  const { data, error, reload } = useData(id ? 'explore:run:' + id : null, () => get<KbFunnelRun>(runPath(id ?? '')));
  const found = data?.counters.new;
  const inRounds = !!data?.rounds?.length;
  const before = useRef(found);
  useEffect(() => {
    // Papers of a search that asks once join the conversation while the rest is still being compared.
    if (found && !inRounds && before.current !== undefined && before.current !== found) {invalidate('explore:topic-papers:');}
    before.current = found;
  }, [found, inRounds]);
  const over = data && !running(data) && expected;
  useEffect(() => {
    if (over) {refreshTopics(); return;}
    if (!data || !running(data) || error) {return;}
    const timer = setTimeout(reload, 1500);
    return () => clearTimeout(timer);
  }, [data, error, over, reload]);
  return data;
}

/** The first line about a paper: what is new in it for this library, else what it is about. */
export function gist({ new_line, theses, work, reason }: KbFinding) {
  const text = new_line || theses[0]?.text || work.abstract || reason;
  return text.length > 300 ? text.slice(0, 299).trimEnd() + '…' : text;
}
export const byline = ({ work }: KbFinding) => {
  const [first, ...others] = work.authors;
  return [first && first + (others.length > 1 ? ' et al.' : others[0] ? ', ' + others[0] : ''), work.publication.year, work.venue].filter(Boolean).join(' · ');
};

type Papers = { items: ReadonlyArray<KbFinding>; current?: string; decide: Decide; open: (workId: string) => void };
/** Papers with the idea of the one above them. They take no place of their own. */
export function Same({ papers: folded, decide, open }: Pick<Papers, 'decide' | 'open'> & { papers: ReadonlyArray<KbFinding> }) {
  const [first] = folded;
  if (!first) {return <></>;}
  return <details className="x-same"><summary><Icon name="layers"/>
    <span>{folded.length === 1 ? <>One more about the same: <b>{titleHead(first.work.title)}</b></> : folded.length + ' more about the same'}</span><Icon name="chevron-down"/></summary>
    <ul className="x-near">{folded.map(item => <li key={item.work.id} data-id={item.id}>
      <button type="button" className="t" onClick={() => open(item.work.id)}><b>{item.work.title}</b><small>{byline(item)}</small></button><Decision item={item} decide={decide}/></li>)}</ul></details>;
}

const NEAR = 3;
/** One paper to start with and up to three beside it. */
function Shown({ portion, items, current, decide, open }: Papers & { portion: Portion }) {
  const [all, showAll] = useState(false);
  const under = foldedUnder(items);
  const [main, ...rest] = portion.papers.filter(item => !isAside(item));
  if (!main) {return <></>;}
  return <div className="x-px" data-portion={portion.n}>
    <article className="x-main" data-on={current === main.work.id || undefined} data-id={main.id}>
      <span className="x-lbl">{portion.n === 1 ? 'Start with this one' : 'Next, this one'}</span>
      <button type="button" className="x-main__t" onClick={() => open(main.work.id)}>{main.work.title}</button>
      <span className="t-meta">{byline(main)}</span>
      <p>{gist(main)}</p>
      <span className="x-here">{main.origin.note || main.reason}</span>
      <div className="x-main__acts"><Decision item={main} decide={decide}/><span className="sp"/>
        <button type="button" className="btn ghost sm" onClick={() => open(main.work.id)}>Open<Icon name="arrow-right"/></button></div>
    </article>
    <Same papers={under.get(main.work.id) ?? []} decide={decide} open={open}/>
    {!!rest.length && <><span className="x-lbl x-lbl--near">Close to it</span>
      <ul className="x-near">{(all ? rest : rest.slice(0, NEAR)).map(item => <li key={item.work.id} data-on={current === item.work.id || undefined} data-id={item.id}>
        <button type="button" className="t" onClick={() => open(item.work.id)}><b>{item.work.title}</b><small>{item.origin.note || item.reason}</small></button>
        <Decision item={item} decide={decide}/>
        <Same papers={under.get(item.work.id) ?? []} decide={decide} open={open}/>
      </li>)}</ul>
      {!all && rest.length > NEAR && <button type="button" className="b54-more" onClick={() => showAll(true)}>{rest.length - NEAR} more from this search</button>}</>}
  </div>;
}

/** Stands under the last papers of a topic. One button: what waits comes first, then the search goes wider. */
function Next({ topicId, waiting, allow }: { topicId: string; waiting: number; allow: Allow }) {
  const [busy, wait] = useState(false);
  async function next() {
    if (!waiting && !await allow('Look for more papers')) {return;}
    wait(true);
    try { await nextPapers(topicId); }
    catch (error) { report(error); }
    finally { wait(false); }
  }
  return <div className="x-next"><button type="button" className="btn line sm" data-act="x-next" disabled={busy} onClick={() => void next()}>
    <Icon name={waiting ? 'arrow-down' : 'search'}/>{waiting ? 'Next papers' : 'Search wider'}</button>
    {!!waiting && <span className="t-meta">{waiting} more {waiting === 1 ? 'waits' : 'wait'}</span>}</div>;
}

/** What the user corrected in this search, with the way back while it can still change something. */
function Corrections({ run, open: changeable }: { run: Pick<KbSearch, 'id' | 'notes'>; open: boolean }) {
  const [busy, wait] = useState(false);
  return <>{run.notes?.map(note => <p className="x-yn" key={note.id}><Icon name="pencil"/><span>Your note: {note.text}</span>
    {changeable && <button type="button" className="btn ghost sm" data-act="x-undo" disabled={busy}
      onClick={() => { wait(true); void dropCorrection(run.id, note.id).catch(report).finally(() => wait(false)); }}>Undo</button>}</p>)}</>;
}

/** Why a search that found papers shows none. */
function nothing({ fit, undecided, new: fresh }: KbSearch, noText: number) {
  if (fresh || (noText > 0 && noText >= fit)) {return null;}
  if (fit) {return 'Nothing here that your library doesn’t have yet.';}
  return undecided ? 'The model could not say about ' + papers(undecided) + ' whether ' + (undecided === 1 ? 'it answers' : 'they answer') + ' the question.'
    : 'None of them answers the question. Other words may find more.';
}

/** One line about the search: the step it is at, or what came of it. */
function line(search: KbSearch, run: KbFunnelRun | undefined, active: boolean, left: { shown: boolean; aside: boolean }) {
  if (active) {
    const now = run && progress(run).find(step => step.state === 'now');
    return (now?.label ?? 'Starting') + (run && brief(run) ? ' · ' + brief(run) : '…');
  }
  if (search.state === 'cancelled') {return 'This search was stopped.';}
  if (!search.found) {return left.shown ? 'What this search brought.' : left.aside ? decided : 'Nothing was found for these words.';}
  const looked = 'Looked through ' + papers(search.found) + ', ' + search.fit + ' on topic' + (search.undecided ? ', ' + search.undecided + ' not judged' : '');
  if (!search.new) {return looked + '.';}
  return looked + (enough(search) ? '. Of the closest, ' : ', ') + kept(search.new) + '.';
}

type Props = Papers & { search: KbSearch; portion: Portion; allow: Allow; next?: ReactNode };
/** One search in the conversation of its topic: what is being done, the first papers it brought and what the user corrected in it. */
export function SearchCard({ search, portion, items, current, decide, allow, open, next }: Props) {
  const [steps, showSteps] = useState(false);
  const run = useProgress(search, steps);
  const [busy, wait] = useState(false);
  const shown = portion.papers.some(item => !isAside(item));
  const aside = !shown && portion.papers.length > 0;
  const noText = run?.counters.no_text ?? search.no_text;
  const empty = aside ? decided : nothing(search, noText);
  const active = run ? running(run) : running(search);
  const stopped = run && !active && !enough(run) && (run.state === 'paused' || run.state === 'error');
  async function pause() {
    wait(true);
    try { await send<KbFunnelRun>('POST', runPath(search.id) + '/pause'); invalidate('explore:run:' + search.id); refreshTopics(); }
    catch (error) { report(error); }
    finally { wait(false); }
  }
  async function resume(choice?: DecisionChoice) {
    if (!run?.checkpoint || !await allow('Continue the search «' + search.query + '»')) {return;}
    wait(true);
    try {
      await send<KbFunnelRun>('POST', runPath(search.id) + '/continue',
        { checkpoint_id: run.checkpoint.id, revision: run.checkpoint.revision, ...(choice && { decision_choice: choice }) });
      invalidate('explore:run:' + search.id);
      invalidate('decisions');
      refreshTopics();
    } catch (error) { report(error); }
    finally { wait(false); }
  }
  return <section className="x-find" data-run={search.id} aria-label={'Search: ' + search.query}>
    <header className="x-find__h"><Icon name={search.watch ? 'bell-ring' : 'search'}/><span className="t">{search.watch ? 'New while watching' : search.query}</span>
      {active && <button type="button" className="btn ghost sm" disabled={busy} onClick={() => void pause()}><Icon name="pause"/>Pause</button>}
      <button type="button" className="ib sm x-find__s" aria-label="Steps of the search" data-tip="Steps of the search" aria-expanded={steps} onClick={() => showSteps(!steps)}><Icon name="chevron-down"/></button></header>
    {!stopped && !(active && steps) && <p className="x-find__n" role={active ? 'status' : undefined}>{line(search, run, active, { shown, aside })}</p>}
    {noText > 0 && <p className="x-find__n">{papers(noText)} had no text to read.</p>}
    {active && run && !steps && <span className="x-runc__p" aria-hidden="true">{progress(run).map(step => <i key={step.id} data-state={step.state}/>)}</span>}
    {steps && (run ? <div className="x-work"><Steps run={run}/></div> : <AnimalLoader size="inline"/>)}
    {!active && !stopped && arxivOnly(search.rounds) && <p className="x-yn" data-note="arxiv"><Icon name="info"/><span>OpenAlex did not answer, so this is from arXiv only.</span><KeyOffer/></p>}
    <Corrections run={run ?? search} open={active || !!stopped}/>
    {active && steps && !(run?.notes?.length) && <p className="x-yn"><Icon name="pencil"/><span>You can correct it while it works, for example «skip surveys».</span></p>}
    {stopped && <Stopped run={run} busy={busy} resume={choice => void resume(choice)}/>}
    <Shown portion={portion} items={items} current={current} decide={decide} open={open}/>
    {!active && !stopped && !shown && !!search.found && empty && <p className="x-find__n">{empty}</p>}
    {search.elsewhere?.map(paper => <p className="x-else" key={paper.work_id}><Icon name="arrow-up-right"/><span>Also on this question, in «{paper.topic_title}»: <button type="button" className="x-lnk"
      onClick={() => openPaper(paper.topic_id, paper.work_id)}>{titleHead(paper.title)}</button></span></p>)}
    {!active && next}
  </section>;
}

/** Papers that came later, at the place of the conversation where the user asked for them. */
function LaterCard({ search, portion, next, ...rest }: Papers & { search: KbSearch; portion: Portion; next?: ReactNode }) {
  const left = portion.papers.some(item => !isAside(item));
  return <section className="x-find" data-run={search.id} aria-label={'More papers: ' + search.query}>
    <header className="x-find__h"><Icon name="search"/><span className="t">More about «{search.query}»</span></header>
    {left ? <Shown portion={portion} {...rest}/> : <p className="x-find__n">{decided}</p>}
    {next}
  </section>;
}

type All = Papers & { topicId: string; searches: ReadonlyArray<KbSearch>; allow: Allow };
/** Every search of a topic with what it brought, by the time it came. The way to more papers stands under the last one. */
export function searchCards({ topicId, searches, allow, ...rest }: All): Array<Card> {
  const cards = searches.flatMap(search => portionsOf(search, rest.items).map(portion =>
    ({ search, portion, at: Date.parse(portion.n > 1 && portion.at ? portion.at : search.created_at) })));
  cards.sort((a, b) => a.at - b.at);
  // While a search works, or waits for the user's decision, nothing else is offered.
  const held = searches.some(search => running(search) || (search.state === 'paused' && !enough(search)));
  const waiting = searches.reduce((sum, search) => sum + (search.waiting ?? 0), 0);
  return cards.map(({ search, portion, at }, i) => {
    const next = i === cards.length - 1 && (!held || waiting > 0) && !searches.some(running) ? <Next topicId={topicId} waiting={waiting} allow={allow}/> : undefined;
    return portion.n === 1
      ? { key: search.id, at, node: <SearchCard search={search} portion={portion} allow={allow} next={next} {...rest}/> }
      : { key: search.id + ':' + portion.n, at, node: <LaterCard search={search} portion={portion} next={next} {...rest}/> };
  });
}
