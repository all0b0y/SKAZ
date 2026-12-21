import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { get, go, Icon, invalidate, report, SelectionBar, send, Side, toast, useData, useFinder, useLook, useRoute } from '../core';
import { AnimalLoader } from '../shared/AnimalLoader';
import type { KbDeckStudyResult, KbStudyOverview, KbStudyPart, KbStudySettings, KbStudyShelfEntry } from '../types';
import { STUDY_KIND } from '../reference/core';
import { Dashboard, Exam, Meter, recall } from './Dashboard';
import { collectShelf, DeckAside, useShelf } from './Shelf';
import type { Entry } from './Shelf';
import { retakeHint } from './retake';
import { Unclear } from './Unclear';
import './layout.css';

const NewDeck = lazy(() => import('./NewDeck'));
const Review = lazy(() => import('./Review'));
const Quiz = lazy(() => import('./Quiz'));

function dueDate(iso?: string | null) {
  if (!iso) {return '—';}
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) {return '—';}
  if (date.toDateString() === new Date().toDateString()) {return 'Today';}
  return date.toLocaleDateString('en-US', {month:'short', day:'numeric'});
}

type Start = { ids?:Array<string>; five?:boolean; test?:string; block?:string; practice?:boolean };

async function fetchStudy({ids, test, block, practice, five}: Start) {
  let study = block ? await get<KbStudyPart>('/kb/study/' + block) :
    (test ? await send<KbDeckStudyResult>('POST', '/kb/study/decks/' + test + '/study', {mode:'all'}) :
      await send<KbDeckStudyResult>('POST', '/kb/study/review', {page_ids: ids, mode: practice ? 'all' : 'due', limit: five ? 5 : null})).study;
  if (!study.total && ids?.length && !practice) {
    study = (await send<KbDeckStudyResult>('POST', '/kb/study/review', {page_ids:ids, mode:'all'})).study;
  }
  if (test && study.result) {study = await send<KbStudyPart>('POST', '/kb/study/' + study.id + '/retake', {mistakes_only:false});}
  return study;
}

function useStudyFinder(rows:Array<Entry>, shelves:Array<ReturnType<typeof useShelf>>, scope:unknown,
  open:(id:string)=>void, main:boolean) {
  const ready = shelves.every(shelf => shelf.ready);
  const more = !ready || shelves.some(shelf => shelf.nextRow);
  const finder = useFinder<KbStudyShelfEntry>({
    ids:rows.map(row => row.page_id), onOpen:open, onCopy:copy,
    all:{scope, load:more ? signal => collectShelf(shelves,main,signal) : undefined},
  });
  function choose(keys:ReadonlySet<string>): Array<KbStudyShelfEntry> {
    if (!ready || !keys.size) {return [];}
    const source = finder.records ? [...finder.records.values()] : rows;
    const entries = source.filter(row => keys.has(row.page_id));
    return entries.length === keys.size ? entries : [];
  }
  function copy(ids:Array<string>):void {
    const entries = choose(new Set(ids));
    if (entries.length) {void window.skazPaper.copyText(entries.map(row => row.title).join('\n')).catch(report);}
  }
  return {...finder, entries:choose(finder.selected), copy};
}

export default function Study() {
  const {p} = useRoute();
  const look = useLook();
  const [dialog, create] = useState(false);
  const [session, show] = useState<{block: KbStudyPart; five:boolean}>();
  const [busy, setBusy] = useState(false);
  const starting = useRef(false);
  const deckShelf = useShelf('decks');
  const tests = useShelf('tests');
  const archive = useShelf('archived');
  const {data: stats, error, reload} = useData('study:overview', () => get<KbStudyOverview>('/kb/study/overview'));
  const settings = useData('study:settings', () => get<KbStudySettings>('/kb/study/settings'));
  const byPage = useMemo(() => new Map(stats?.decks.map(item => [item.page_id, item])), [stats]);
  const all = [...deckShelf.rows, ...tests.rows, ...archive.rows];
  const decks = all.filter(item => item.kind === 'deck');
  const id = p.d;
  const unclear = p.tab === 'unclear';
  const picked = all.find(item => item.page_id === id);
  // An open test is the side list's current row, like an open chat in Chats.
  const taking = session?.block.kind === 'test' ? session.block.save.page_id : null;
  if (session && id) {show(undefined);}
  const overview = () => { show(undefined); go('study'); };

  const start = useCallback((args:Start = {}) => {
    if (starting.current) {return;}
    starting.current = true;
    setBusy(true);
    void fetchStudy(args).then(study => {
      if (!study.total) {toast('No cards or questions are ready.'); return;}
      if (p.d || p.review || p.test || p.block || p.cards || unclear) {go('study');}
      show({block:study, five:!!args.five});
    }).catch(report).finally(() => {
      starting.current = false;
      setBusy(false);
    });
  }, [p.d,p.review,p.test,p.block,p.cards,unclear]);
  function open(id:string) {
    if (all.find(row => row.page_id === id)?.kind === 'test') {start({test:id});}
    else { show(undefined); go('study', {d:id}); }
  }
  const scope = useMemo(() => [deckShelf.root, tests.root, archive.root], [deckShelf.root, tests.root, archive.root]);
  // The table groups archived decks with decks. The side list has a separate
  // archive that also contains tests. Keep each selection in its display order.
  const main = useStudyFinder([...decks,...tests.rows], [deckShelf,archive,tests], scope, open, true);
  const side = useStudyFinder(all, [deckShelf,tests,archive], scope, open, false);
  const selection = main.selected.size ? main : side;
  const selected = selection.entries;
  function close() {
    show(undefined);
    if (session?.block.kind === 'test') {invalidate('study:shelf:tests');}
  }
  useEffect(() => {
    if (p.review || p.test || p.block) {start({five:p.review === '5', test:p.test, block:p.block});}
    else if (p.cards) {start({ids:[p.cards]});}
  }, [p.review, p.test, p.block, p.cards, start]);
  useEffect(() => {
    function key(e: KeyboardEvent) {
      if (unclear || e.key !== 'Enter' || e.defaultPrevented || !stats?.ready || e.isComposing || e.repeat || session || p.d ||
          document.querySelector('.scrim,.pop,.rvw') || document.activeElement?.closest('input,textarea,button,[tabindex],[contenteditable=true]')) {return;}
      e.preventDefault();
      start();
    }
    document.addEventListener('keydown', key);
    return () => document.removeEventListener('keydown', key);
  }, [start,stats?.ready,session,p.d,unclear]);
  const loadingOverview = !stats && !error;
  const loadingShelf = [deckShelf, tests, archive].some(shelf => !shelf.root && !shelf.error);
  const newDeck = () => create(true);
  function sideEntry(item:Entry) {
    const stat = byPage.get(item.page_id);
    const style = STUDY_KIND[item.kind];
    return <button type="button" className="sd-row" key={item.page_id} data-act={item.kind === 'deck' ? 'sm-deck' : 'sm-test'} data-id={item.page_id} {...side.row(item.page_id)} aria-current={p.d === item.page_id || taking === item.page_id || undefined}>
      <Icon name={item.archived_at ? 'archive' : style?.[0] ?? 'layers'}/>
      <span className="t">{item.title}</span>
      {!!stat?.due && <span className="st st-side-due" data-tone="accent">{stat.due}</span>}
      <span className="n">{stat?.cards ?? item.cards}</span>
    </button>;
  }
  return <>
    <Side>
      <div className="sd-head"><h2>Study</h2>
        <button type="button" className="ib" data-act="w51-deck" data-tip="New deck or test" data-tip-pos="below" aria-label="New" onClick={newDeck}><Icon name="plus"/></button>
      </div>
      <div className="sd-list" onFocusCapture={main.clear} onMouseDownCapture={main.clear}>
        <button type="button" className="sd-row" aria-current={!p.d && !unclear && !taking || undefined} onClick={overview}><Icon name="gauge"/><span className="t">Overview</span></button>
        <button type="button" className="sd-row" data-act="study-unclear" aria-current={unclear || undefined}
          onClick={() => {side.clear(); go('study',{tab:'unclear'});}}><Icon name="circle-help"/><span className="t">Unclear</span></button>
        <div className="sd-group">Decks</div>{deckShelf.rows.map(sideEntry)}{deckShelf.tail}
        <div className="sd-group">Tests</div>{tests.rows.map(sideEntry)}{tests.tail}
        <div className="sd-group">Archived</div>{archive.rows.map(sideEntry)}{archive.tail}
      </div>
    </Side>
    <div className="pg" onFocusCapture={side.clear} onMouseDownCapture={side.clear}><div className="pg-in sm-pg">
      <header className="pg-head"><h1 className="pg-title">Study</h1>
        <div className="pg-meta"><Exam date={settings.data?.exam_date} today={stats?.forecast[0]?.day}/><span>{look.animals && look.zoo.length ? 'Your animals keep you company' : 'A little every day keeps the curve flat'}</span></div>
        <div className="pg-actions">
          {busy && <span role="status" aria-label="Preparing study session"><AnimalLoader size="inline"/></span>}
          <button type="button" className="btn line sm" data-act="w51-deck" data-tip="A deck of cards or a test" data-tip-pos="below" onClick={newDeck}><Icon name="plus"/>New</button></div>
      </header>
      {unclear ? <Unclear/> : <>
      {error && <p role="alert">{error.message}<button type="button" className="btn ghost sm" onClick={reload}>Retry</button></p>}
      {!busy && loadingOverview && <AnimalLoader size="panel" label="Loading study overview…"/>}
      {stats && <Dashboard stats={stats} pending={busy} start={five => start({five})}/>}
      <div className="pg-sec"><h2>Decks</h2>{!busy && !loadingOverview && loadingShelf && <span role="status" aria-label="Loading study list"><AnimalLoader size="inline"/></span>}<span className="t-meta">FSRS · target recall 90%</span></div>
      <div className="tbl-wrap"><table className="tbl sm-table"><thead><tr>
        <th>Deck</th><th className="num">Cards</th><th className="num">Due</th><th>Recall</th><th>Next</th><th>Made from</th><th/>
      </tr></thead><tbody>
        {decks.map(item => {
          const id = item.page_id, stat = byPage.get(id), source = stat?.sources[0];
          return <tr key={id} className={'row' + (item.archived_at ? ' is-arch' : '')} data-act="sm-deck" data-id={id} {...main.row(id)}>
            <td><div className="sm-deck"><b>{item.title}</b>{item.archived_at && <span className="st" data-tone="line">Archived</span>}</div></td>
            <td className="num">{stat?.cards ?? item.cards}</td>
            <td className="num">{stat?.due ? <b className="sm-duen">{stat.due}</b> : '—'}</td>
            <td>{typeof stat?.retention.value === 'number' ? <span className="sm-rec"><Meter value={stat.retention.value}/><span className="tnum">{recall(stat.retention)}</span></span> : '—'}</td>
            <td className="t-meta">{dueDate(stat?.next_due)}</td>
            <td><span className="sm-from">{source && stat && <><Icon name="file-text"/><span className="t">{source.title}</span>{stat.sources.length > 1 && <small>+{stat.sources.length - 1}</small>}</>}</span></td>
            <td>{!!stat?.due && <button type="button" className="btn line sm" data-act="sm-review" data-id={id} disabled={busy} onClick={() => start({ids:[id]})}>Review</button>}</td>
          </tr>;
        })}
      </tbody></table></div>
      {deckShelf.tail}{archive.tail}
      <div className="pg-sec"><h2>Tests</h2><span className="t-meta">Questions written from your wiki</span></div>
      <div className="sm-tests">
        {tests.rows.map(item => <button type="button" key={item.page_id} className="sm-test" data-act="sm-test" data-id={item.page_id} {...main.row(item.page_id)} disabled={busy}>
          <span className="t"><b>{item.title}</b><small>{[item.cards + ' questions', retakeHint(item.last_finished)].filter(Boolean).join(' · ')}</small></span>
          {item.last_total && typeof item.last_correct === 'number' ? <span className="sm-score"><span className="tnum">{item.last_correct} of {item.last_total}</span>
            <Meter value={item.last_correct / item.last_total}/></span> : <span className="st" data-tone="line">Not taken</span>}
        </button>)}
      </div>
      {tests.tail}
      </>}
    </div></div>
    {id && !session && <DeckAside key={id} id={id} entry={picked} stats={byPage.get(id)} settings={settings.data} close={overview} pending={busy}
      start={() => start({ids:[id], practice:!byPage.get(id)?.due && !stats?.new})}/>}
    {!session && <SelectionBar count={selected.length} onClose={selection.clear}>
      <button type="button" className="btn ghost sm" onClick={() => selection.copy([...selection.selected])}>Copy</button>
      {selected.every(row => row.kind === 'deck' && !row.archived_at) &&
        <button type="button" className="btn fill sm" onClick={() => { start({ids:selected.map(row => row.page_id)}); selection.clear(); }}>Review</button>}
    </SelectionBar>}
    <Suspense fallback={<div className="sm-opening">
      <AnimalLoader size="page" label={session ? 'Preparing study session…' : 'Opening editor…'}/>
    </div>}>
      {(dialog || p.m || p.deck) && <NewDeck materialId={p.m} pageId={p.deck === '1' ? undefined : p.deck} onClose={() => {
        create(false); if (p.m || p.deck) {go('study');}
      }}/>}
      {session?.block.kind === 'deck' && <Review key={session.block.id} initial={session.block} five={session.five} close={close}/>}
      {session?.block.kind === 'test' && <Quiz key={session.block.id} initial={session.block} onResult={() => invalidate('study:shelf:tests')} close={close}/>}
    </Suspense>
  </>;
}
