import { useCallback, useEffect, useRef, useState } from 'react';
import type { KbStudyDay, KbStudyDeckStats, KbStudyOverview, KbStudyShelfEntry } from '../../api/kb/types.gen';
import { PaperIcon } from '../paper/Icon';
import { plural } from '../document/text';
import { useLoad } from '../document/useLoad';
import { useLibrary, usePrefs, useServices, useUi } from '../state/context';
import { Button, Spinner } from '../ui';
import { PageControls } from '../ui/cursorPage';
import { studyApi } from './api';
import { useStudyFromPage } from './DeckPage';
import { NewDeck } from './NewDeck';
import { useShelfSection } from './StudyShelf';

function ExamDate({ date, today }: { date?: string | null; today?: string }) {
  if (!date || !today || date < today) { return null; }
  // ISO calendar days have no UTC offset. Compare dates without crossing a DST boundary.
  const days = (Date.parse(date) - Date.parse(today)) / 86_400_000;
  const label = new Date(date).toLocaleDateString('en', { month: 'long', day: 'numeric', timeZone: 'UTC' });
  return <span>Exam on <b>{label}</b> · {days ? plural(days, 'day') + ' away' : 'today'}</span>;
}

function Schedule({ days, total }: { days: Array<KbStudyDay>; total: number }) {
  const peak = Math.max(1,...days.map(d=>d.count));
  return <section className="sm-card sm-wide">
    <div className="sm-card__h"><h2>What is coming</h2><span className="t-meta">{plural(total,'card')} over two weeks · SKAZ spreads them out</span></div>
    <div className="sm-fc" role="img" aria-label="Cards due over the next 14 days">
      {days.map(({day,count}, i)=><span key={day} className={'sm-fc__c'+(!i?' is-today':'')} title={plural(count,'card')}>
        <span className="sm-fc__d">{Array.from({length:8},(_,k)=><i key={k} className={k<(count?Math.max(1,Math.round(count/peak*8)):0)?'on':''}/>)}</span>
        <small>{i===0?'Today':new Date(day).toLocaleDateString('en',{weekday:'narrow',timeZone:'UTC'})}</small></span>)}
    </div>
  </section>;
}

function Activity({ overview, animals }: { overview: KbStudyOverview; animals: boolean }) {
  const index = overview.week.findIndex(day => day.day === overview.forecast[0]?.day);
  const done = overview.week.map(day => day.count > 0);
  const recall = overview.retention.value;
  const series = overview.weeks.flatMap(({ value }, i) => value === null ? [] : [{ i, v: value }]);
  const min=Math.min(.82,...series.map(p=>p.v)), max=Math.max(.96,...series.map(p=>p.v));
  return <>
    <section className="sm-card s50-week">
      <div className="sm-card__h"><h2>This week</h2><span className="t-meta">{plural(overview.active_days,'day')} with cards · rest days count too</span></div>
      <ol className="s50w" aria-label="This week">{['Mon','Tue','Wed','Thu','Fri','Sat','Sun'].map((d,i)=>
        <li key={d} className={'s50w__d'+(index===i?' is-today':index<i?' is-later':'')+(done[i]?' is-on':'')}>
          <span className="s50w__p">{done[i]? animals?<span data-perch="auto" data-size="11" data-cell="4" data-seed={i+3}/>:<i className="s50w__ink"/>:index===i?<span className="s50w__q">today</span>:null}</span>
          <span className="s50w__l">{d}</span><span className="vh">{done[i]?'studied':index===i?'not yet':index<i?'':'rest'}</span></li>)}</ol>
    </section>
    <section className="sm-card">
      <div className="sm-card__h"><h2>How memory is holding</h2><span className="t-meta">12 weeks</span></div>
      <div className="sm-stat"><span className="sm-mid tnum">{recall!==null?Math.round(recall*100)+'%':'—'}</span><small>of reviews answered right</small></div>
      <svg className="sm-spark" viewBox="0 0 180 46" aria-hidden="true">{series.map(({i,v},n)=>
        <circle key={i} cx={6+i*168/11} cy={40-(v-min)/(max-min)*34} r={n===series.length-1?3.6:2.2} className={n===series.length-1?'last':''}/>)}</svg>
    </section>
  </>;
}

function DeckRow({deck, stats, review, busy}:{
  deck: KbStudyShelfEntry; stats?: KbStudyDeckStats; review: () => void; busy: boolean;
}) {
  const open = useUi(s => s.openDocument);
  const recall = stats?.retention.value;
  const next = stats?.next_due;
  const sources = stats?.sources ?? [];
  const show=()=>open({type:'page',id:deck.page_id});
  return <tr className="row" tabIndex={0} onClick={show} onKeyDown={e=>{if(e.key==='Enter'&&e.target===e.currentTarget){show();}}}>
    <td><div className="sm-deck"><b role="heading" aria-level={3}>{deck.title}</b></div></td><td className="num">{stats?.cards ?? '—'}</td>
    <td className="num">{stats?.due?<b className="sm-duen">{stats.due}</b>:'—'}</td>
    <td>{recall!==null&&recall!==undefined?<span className="sm-rec"><span className="sm-meter">{Array.from({length:10},(_,i)=><i key={i} className={i<Math.round(recall*10)?'on':''}/>)}</span><span className="tnum">{Math.round(recall*100)}%</span></span>:'—'}</td>
    <td className="t-meta">{stats?.due?'Today':next?new Date(next).toLocaleDateString():'—'}</td>
    <td><span className="sm-from">{sources.length>0&&<PaperIcon name="file-text"/>}<span className="t">{sources[0]?.title??'—'}</span>{sources.length>1&&<small>+{sources.length-1}</small>}</span></td>
    <td><button type="button" className="btn line sm" disabled={busy||!stats?.cards} onClick={e=>{e.stopPropagation();review();}}>Review</button></td>
  </tr>;
}

export function StudyOverview() {
  const { client } = useServices();
  const open = useUi(s => s.openDocument);
  const root = useLibrary(s => s.library?.root) ?? '';
  const revision = useLibrary(s => s.revision);
  const [creating, setCreating] = useState(false);
  const animals=usePrefs(s=>s.animals);
  const study=useStudyFromPage();
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState<string|null>(null);
  const stamp=String(revision);
  const decks=useShelfSection('decks',root,stamp,true);
  const tests=useShelfSection('tests',root,stamp,true);
  const reviewing = useUi(s => s.right?.kind === 'study');
  const {state, reload} = useLoad(JSON.stringify([root, stamp]), () => studyApi.overview(client));
  const {state: settings} = useLoad(root, () => studyApi.settings(client));
  const overview = state.value;
  const stats = new Map(overview?.decks.map(deck => [deck.page_id, deck]));
  const ready = overview?.ready;
  const wasReviewing = useRef(reviewing);
  useEffect(() => {
    if (wasReviewing.current && !reviewing) { reload(); }
    wasReviewing.current = reviewing;
  }, [reviewing, reload]);
  const start = useCallback(async (deck?: KbStudyDeckStats, short = false) => {
    if (busy || ready === undefined || (short && !ready)) { return; }
    setBusy(true);
    setError(await study(deck?.page_id ?? null, (deck ? deck.due : ready) ? 'due' : 'all', short ? 5 : undefined));
    setBusy(false);
  }, [busy, ready, study]);
  useEffect(()=>{
    const key=(e:KeyboardEvent)=>{
      if(e.key==='Enter'&&e.target===document.body&&!document.querySelector('[role=dialog]')&&overview?.decks.some(d=>d.cards)&&!creating&&!reviewing){void start();}
    };
    window.addEventListener('keydown',key);
    return ()=>window.removeEventListener('keydown',key);
  }, [start, overview, creating, reviewing]);
  return <section className="pg" aria-label="Study overview" data-pane="center"><div className="pg-in sm-pg">
    <header className="pg-head"><div><h1 className="pg-title">Study</h1><div className="pg-meta"><ExamDate date={settings.value?.exam_date} today={overview?.forecast[0]?.day}/><span>{animals?'Your animals keep you company':'A little every day keeps the curve flat'}</span></div></div>
      <button type="button" className="btn line sm" onClick={()=>setCreating(true)}><PaperIcon name="plus"/>New deck</button></header>
    {creating&&<NewDeck onClose={()=>setCreating(false)}/>}
    {state.load==='error'&&<p role="alert">{state.error} <Button onClick={reload}>Try again</Button></p>}
    {error&&<p role="alert">{error}</p>}
    <div className="sm-bento s50b">
      <section className="sm-card s50-now">
        {ready!==undefined&&overview?.decks.some(d=>d.cards)?<><div className="s50-now__t"><span className="s50-now__n tnum">{ready}</span><div><b>{ready===1?'card is':'cards are'} ready for you</b>{ready>0&&<small>about {plural(overview.estimated_minutes,'minute')} · a few minutes is enough</small>}</div></div>
          <div className="s50-now__acts"><button type="button" className="btn accent lg" disabled={busy} onClick={()=>void start()}><PaperIcon name="play"/>{ready?'Start':'Review all'}<kbd>↵</kbd></button><button type="button" className="btn line lg" disabled={busy||!ready} onClick={()=>void start(undefined,true)}>Just 5 cards</button></div></>
          :decks.loaded&&!decks.rows.length?<><h2>Make your first deck</h2><p className="t-meta">Choose pages or materials and preview the cards before saving them here.</p><div className="s50-now__acts"><button type="button" className="btn accent lg" onClick={()=>setCreating(true)}>New deck</button></div></>
          :state.load==='loading'||decks.loading?<Spinner label="Reading the deck"/>:<p>Nothing to review now.</p>}
        {animals&&<div className="s50-now__pet" data-perch="auto" data-size="12" data-cell="3" data-seed="7" aria-hidden="true"/>}
      </section>
      {overview && <><Activity overview={overview} animals={animals}/><Schedule days={overview.forecast} total={overview.forecast_total}/></>}
    </div>
    <div className="pg-sec"><h2>Decks</h2></div>
    {decks.error&&<p role="alert">{decks.error} <Button onClick={decks.reload}>Try again</Button></p>}
    {decks.rows.length?<div className="tbl-wrap"><table className="tbl sm-table"><thead><tr><th>Deck</th><th className="num">Cards</th><th className="num">Due</th><th>Recall</th><th>Next</th><th>Made from</th><th/></tr></thead>
      <tbody>{decks.rows.map(d => {
        const row = stats.get(d.page_id);
        return <DeckRow key={d.page_id} deck={d} stats={row} review={()=>void start(row)} busy={busy}/>;
      })}</tbody></table></div>:decks.loaded&&!decks.rows.length&&<p className="t-meta">Saved decks appear here.</p>}
    <PageControls label="Decks" page={decks}/>
    <div className="pg-sec"><h2>Tests</h2><span className="t-meta">Questions written from your wiki</span></div>
    {tests.error&&<p role="alert">{tests.error} <Button onClick={tests.reload}>Try again</Button></p>}
    <div className="sm-tests">{tests.rows.map(t=><button type="button" key={t.page_id} className="sm-test" onClick={()=>open({type:'page',id:t.page_id})}><span className="t"><b>{t.title}</b></span></button>)}</div>
    {tests.loaded&&!tests.rows.length&&<p className="t-meta">Ask an agent for a test from your materials, then save it to Study.</p>}
    <PageControls label="Tests" page={tests}/>
  </div></section>;
}
