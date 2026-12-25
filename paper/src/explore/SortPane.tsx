import { useState } from 'react';
import { Icon, report, useData } from '../core';
import { AnimalLoader } from '../shared/AnimalLoader';
import type { KbSortPaper } from '../types';
import type { Allow } from './consent';
import { Options } from './Options';
import { byline } from './SearchCard';
import { sortingOf, sortPapers } from './topics';

/** From here on the papers of a topic are worth going through in one go. */
export const MANY = 15;
type Choice = 'keep' | 'remove' | 'later';
const choices = [['keep', 'Keep'], ['remove', 'Remove'], ['later', 'Later']] as const satisfies ReadonlyArray<readonly [Choice, string]>;
// What the user has marked is there when they come back from reading one of the papers.
const begun = new Map<string, ReadonlyMap<string, Choice>>();
const papers = (n: number) => n + (n === 1 ? ' paper' : ' papers');

export function SortOffer({ waiting, sort }: { waiting: number; sort: () => void }) {
  return <section className="x-offer" aria-label="Papers that wait"><Icon name="list-checks"/>
    <div><b>{papers(waiting)} {waiting === 1 ? 'waits' : 'wait'} for your decision</b><small>The specialist can say about each what it would keep and what it would remove. You decide.</small></div>
    <button type="button" className="btn line sm" data-act="x-sort" onClick={sort}>Sort papers</button></section>;
}

type Props = { topicId: string; chatId: string | undefined; allow: Allow; open: (workId: string) => void; close: () => void };
/** Every paper without a decision, with the advice of the specialist. Nothing changes until the button is pressed. */
export function SortPane({ topicId, chatId, allow, open, close }: Props) {
  const { data, error, reload } = useData('explore:sorting:' + topicId, () => sortingOf(topicId, false));
  const [picked, set] = useState<ReadonlyMap<string, Choice>>(() => begun.get(topicId) ?? new Map());
  const [busy, wait] = useState(false);
  // The list is there at once. The specialist is asked beside it, and only about papers it has not advised on.
  const lacking = !!data?.items.some(item => !item.advice);
  const advised = useData(lacking ? 'explore:advice:' + topicId : null, () => sortingOf(topicId, true));
  const told = new Map(advised.data?.items.map(item => [item.paper.work.id, item]));
  const items = (data?.items ?? []).map(item => item.advice ? item : { ...item, ...told.get(item.paper.work.id), paper: item.paper });
  const reading = lacking && !advised.data && !advised.error;
  const silent = lacking && !reading && (!!advised.error || advised.data?.silent);
  const choice = ({ paper, advice }: KbSortPaper): Choice => picked.get(paper.work.id) ?? advice ?? 'later';
  const keep = items.filter(item => choice(item) === 'keep').map(item => item.paper.work.id);
  const remove = items.filter(item => choice(item) === 'remove').map(({ paper, advice, why }) => ({ work_id: paper.work.id, reason: advice === 'remove' ? why : '' }));
  function pick(workId: string, next: Choice) {
    const all = new Map(picked).set(workId, next);
    begun.set(topicId, all);
    set(all);
  }
  async function sort() {
    if (!chatId || busy) {return;}
    wait(true);
    try {
      if (keep.length && !await allow('Add ' + papers(keep.length) + ' to Materials')) {return;}
      await sortPapers(topicId, { chat_id: chatId, keep, remove });
      begun.delete(topicId);
      close();
    } catch (error_) { report(error_); reload(); }
    finally { wait(false); }
  }
  const what = [keep.length && 'keep ' + keep.length, remove.length && 'remove ' + remove.length].filter(Boolean).join(', ');
  return <>
    <header className="tp-h"><span className="x-lbl">Sort papers</span><span className="sp"/>
      <button type="button" className="ib sm" aria-label="Close sorting" data-tip="Close" data-tip-pos="below" onClick={close}><Icon name="x"/></button></header>
    {!data ? error ? <div className="tp-scroll"><p role="alert">{error.message}</p><button type="button" className="btn line sm" onClick={reload}>Retry</button></div> : <AnimalLoader size="page" label="Collecting the papers…"/>
      : <><div className="tp-scroll" tabIndex={-1}>
        <h2>{data.total ? papers(data.total) + (data.total === 1 ? ' waits' : ' wait') + ' for you' : 'Nothing waits for you'}</h2>
        <p className="t-meta" role="status">{!data.total ? 'You decided about every paper of this topic.'
          : reading ? <><AnimalLoader size="icon"/> The specialist is looking through them. You can already decide yourself.</>
            : silent ? 'The specialist did not answer' + (items.some(item => item.advice) ? ' about some of them. Those are not marked.' : ', so nothing is marked. You can decide yourself.')
              : 'The specialist has marked what it would do. Change anything you disagree with.'}</p>
        {data.total > items.length && <p className="t-meta">Here are {items.length} of them. The rest come after these.</p>}
        <ul className="x-sort">{items.map(item => <li key={item.paper.work.id} data-work={item.paper.work.id} data-choice={choice(item)}>
          <button type="button" className="t" onClick={() => open(item.paper.work.id)}>{item.paper.work.title}</button>
          <span className="t-meta">{byline(item.paper)}</span>
          {item.why && <p>{item.why}</p>}
          <Options label={'What to do with «' + item.paper.work.title + '»'} items={choices} value={choice(item)} disabled={busy} choose={next => pick(item.paper.work.id, next)}/>
        </li>)}</ul></div>
      {!!items.length && <footer className="x-sort__f"><small>Kept papers go to Materials. Of a removed one the dossier keeps a short trace, so it does not come back.</small>
        <button type="button" className="btn fill" data-act="x-sort-go" disabled={busy || !chatId || !what} onClick={() => void sort()}>{busy && <AnimalLoader size="icon"/>}{what ? what.slice(0, 1).toUpperCase() + what.slice(1) : 'Nothing is marked'}</button></footer>}</>}
  </>;
}
