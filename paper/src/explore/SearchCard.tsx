import { useEffect, useRef, useState } from 'react';
import { get, Icon, invalidate, report, send, useData } from '../core';
import type { KbFinding, KbFunnelRun, KbSearch } from '../types';
import type { Allow } from './consent';
import { running } from './data';
import type { DecisionChoice } from './data';
import { Decision, isAside } from './decide';
import type { Decide } from './decide';
import { Steps, Stopped } from './Steps';
import { refreshTopics } from './topics';

const runPath = (id: string) => '/kb/explore/runs/' + encodeURIComponent(id);
const papers = (n: number) => n + (n === 1 ? ' paper' : ' papers');
const decided = 'You decided about every paper of this search.';
const kept = (n: number) => n === 1 ? 'one was new to you' : n + ' were new to you';

/** A search that works or waits is followed step by step. A finished one is told by its numbers. */
function useProgress(search: KbSearch) {
  const live = running(search) || search.state === 'paused' || search.state === 'error';
  const run = useFollowedRun(live ? search.id : undefined, running(search));
  return live ? run : undefined;
}
/** `expected`: the page still believes that it runs, so its end is news for the topics. */
export function useFollowedRun(id: string | undefined, expected = false) {
  const { data, error, reload } = useData(id ? 'explore:run:' + id : null, () => get<KbFunnelRun>(runPath(id ?? '')));
  const found = data?.counters.new;
  const before = useRef(found);
  useEffect(() => {
    // Papers join the conversation while the rest is still being compared.
    if (found && before.current !== undefined && before.current !== found) {invalidate('explore:topic-papers:');}
    before.current = found;
  }, [found]);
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

type Props = {
  search: KbSearch; items: ReadonlyArray<KbFinding>; current?: string; decide: Decide; allow: Allow;
  open: (workId: string) => void;
};
const NEAR = 3;
/** One search in the conversation of its topic: what is being done, then one paper to start with and up to three beside it. */
export function SearchCard({ search, items, current, decide, allow, open }: Props) {
  const run = useProgress(search);
  const [busy, wait] = useState(false);
  const [all, showAll] = useState(false);
  const rows = items.filter(item => item.run_id === search.id && !isAside(item));
  const aside = items.filter(item => item.run_id === search.id && isAside(item)).length;
  const [main, ...rest] = rows;
  const active = run ? running(run) : running(search);
  const stopped = run && !active && (run.state === 'paused' || run.state === 'error');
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
    <header className="x-find__h"><Icon name="search"/><span className="t">{search.query}</span>
      {active && <button type="button" className="btn ghost sm" disabled={busy} onClick={() => void pause()}><Icon name="pause"/>Pause</button>}</header>
    {run && (active ? <div className="x-work" role="status"><Steps run={run}/></div> : stopped && <Stopped run={run} busy={busy} resume={choice => void resume(choice)}/>)}
    {!active && !stopped && <p className="x-find__n">{search.found
      ? 'Looked through ' + papers(search.found) + ', ' + search.fit + ' on topic' + (search.new ? ', ' + kept(search.new) : '') + '.'
      : search.state === 'cancelled' ? 'This search was stopped.' : main ? 'What this search brought.' : aside ? decided : 'Nothing was found for these words.'}</p>}
    {main && <div className="x-px">
      <article className="x-main" data-on={current === main.work.id || undefined} data-id={main.id}>
        <span className="x-lbl">Start with this one</span>
        <button type="button" className="x-main__t" onClick={() => open(main.work.id)}>{main.work.title}</button>
        <span className="t-meta">{byline(main)}</span>
        <p>{gist(main)}</p>
        <div className="x-main__acts"><Decision item={main} decide={decide}/><span className="sp"/>
          <button type="button" className="btn ghost sm" onClick={() => open(main.work.id)}>Open<Icon name="arrow-right"/></button></div>
      </article>
      {!!rest.length && <><span className="x-lbl x-lbl--near">Close to it</span>
        <ul className="x-near">{(all ? rest : rest.slice(0, NEAR)).map(item => <li key={item.work.id} data-on={current === item.work.id || undefined} data-id={item.id}>
          <button type="button" className="t" onClick={() => open(item.work.id)}><b>{item.work.title}</b><small>{item.origin.note || item.reason}</small></button>
          <Decision item={item} decide={decide}/>
        </li>)}</ul>
        {!all && rest.length > NEAR && <button type="button" className="b54-more" onClick={() => showAll(true)}>{rest.length - NEAR} more from this search</button>}</>}
    </div>}
    {!active && !stopped && !main && !!search.found && <p className="x-find__n">{aside ? decided : 'Nothing here that your library doesn’t have yet.'}</p>}
  </section>;
}
