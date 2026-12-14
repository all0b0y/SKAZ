import { useEffect, useState } from 'react';
import { dayOf, useReviews } from './reviews';
import { PaperIcon } from '../paper/Icon';
import { plural } from '../document/text';
import { useLoad } from '../document/useLoad';
import { useLibrary, usePrefs, useServices, useUi } from '../state/context';
import { Button, Spinner } from '../ui';
import { PageControls } from '../ui/cursorPage';
import { studyApi } from './api';
import type { KbDeckView } from './api';
import { useStudyFromPage } from './DeckPage';
import { NewDeck } from './NewDeck';
import { useShelfSection } from './StudyShelf';

function Schedule({ decks }: { decks: KbDeckView[] }) {
  const today = new Date();
  const days = Array.from({length:14}, (_,i) => ({
    date:new Date(today.getFullYear(),today.getMonth(),today.getDate()+i), count:0
  }));
  for (const card of decks.flatMap(d=>d.cards)) {
    if (card.suspended || !card.due) { continue; }
    const day = days[dayOf(new Date(card.due))-dayOf(today)];
    if (day) {day.count++;}
  }
  const peak = Math.max(1,...days.map(d=>d.count));
  return <section className="sm-card sm-wide">
    <div className="sm-card__h"><h2>What is coming</h2><span className="t-meta">{plural(days.reduce((n,d)=>n+d.count,0),'card')} over two weeks · SKAZ spreads them out</span></div>
    <div className="sm-fc" role="img" aria-label="Cards due over the next 14 days">
      {days.map(({date,count}, i)=><span key={i} className={'sm-fc__c'+(!i?' is-today':'')} title={plural(count,'card')}>
        <span className="sm-fc__d">{Array.from({length:8},(_,k)=><i key={k} className={k<(count?Math.max(1,Math.round(count/peak*8)):0)?'on':''}/>)}</span>
        <small>{i===0?'Today':date.toLocaleDateString('en',{weekday:'narrow'})}</small></span>)}
    </div>
  </section>;
}

function Activity({root,animals}:{root:string;animals:boolean}) {
  const today=new Date(), day=dayOf(today), index=(today.getDay()+6)%7;
  const reviews=useReviews(root).filter(r=>r.day>day-84 && r.day<=day);
  const done=Array.from({length:7},(_,i)=>reviews.some(r=>r.day===day-index+i));
  const recall=(rows:typeof reviews)=>rows.filter(r=>r.remembered).length/rows.length;
  const series=Array.from({length:12},(_,i)=>reviews.filter(r=>Math.floor((day-r.day)/7)===11-i))
    .flatMap((rows,i)=>rows.length?[{i,v:recall(rows)}]:[]);
  const min=Math.min(.82,...series.map(p=>p.v)), max=Math.max(.96,...series.map(p=>p.v));
  return <>
    <section className="sm-card s50-week">
      <div className="sm-card__h"><h2>This week</h2><span className="t-meta">{plural(done.filter(Boolean).length,'day')} with cards · rest days count too</span></div>
      <ol className="s50w" aria-label="This week">{['Mon','Tue','Wed','Thu','Fri','Sat','Sun'].map((d,i)=>
        <li key={d} className={'s50w__d'+(index===i?' is-today':index<i?' is-later':'')+(done[i]?' is-on':'')}>
          <span className="s50w__p">{done[i]? animals?<span data-perch="auto" data-size="11" data-cell="4" data-seed={i+3}/>:<i className="s50w__ink"/>:index===i?<span className="s50w__q">today</span>:null}</span>
          <span className="s50w__l">{d}</span><span className="vh">{done[i]?'studied':index===i?'not yet':index<i?'':'rest'}</span></li>)}</ol>
    </section>
    <section className="sm-card">
      <div className="sm-card__h"><h2>How memory is holding</h2><span className="t-meta">12 weeks</span></div>
      <div className="sm-stat"><span className="sm-mid tnum">{reviews.length?Math.round(recall(reviews)*100)+'%':'—'}</span><small>of reviews answered right on this device</small></div>
      <svg className="sm-spark" viewBox="0 0 180 46" aria-hidden="true">{series.map(({i,v},n)=>
        <circle key={i} cx={6+i*168/11} cy={40-(v-min)/(max-min)*34} r={n===series.length-1?3.6:2.2} className={n===series.length-1?'last':''}/>)}</svg>
    </section>
  </>;
}

function DeckRow({deck,review,busy}:{deck:KbDeckView;review:()=>void;busy:boolean}) {
  const open=useUi(s=>s.openDocument);
  const cards=deck.cards.filter(c=>!c.suspended);
  const graded=cards.filter(c=>c.graded);
  const recall=graded.filter(c=>c.graded!=='again').length/graded.length;
  const next=cards.flatMap(c=>c.due?[c.due]:[]).sort()[0];
  const sources=new Map(cards.flatMap(c=>c.citations.map(ref=>[ref.material_id,ref.material_title] as const)));
  const show=()=>open({type:'page',id:deck.page_id});
  return <tr className="row" tabIndex={0} onClick={show} onKeyDown={e=>{if(e.key==='Enter'&&e.target===e.currentTarget){show();}}}>
    <td><div className="sm-deck"><b>{deck.title}</b></div></td><td className="num">{deck.cards.length}</td>
    <td className="num">{deck.due?<b className="sm-duen">{deck.due}</b>:'—'}</td>
    <td>{graded.length?<span className="sm-rec"><span className="sm-meter">{Array.from({length:10},(_,i)=><i key={i} className={i<Math.round(recall*10)?'on':''}/>)}</span><span className="tnum">{Math.round(recall*100)}%</span></span>:'—'}</td>
    <td className="t-meta">{deck.due?'Today':next?new Date(next).toLocaleDateString():'—'}</td>
    <td><span className="sm-from">{sources.size>0&&<PaperIcon name="file-text"/>}<span className="t">{[...sources.values()][0]??'—'}</span>{sources.size>1&&<small>+{sources.size-1}</small>}</span></td>
    <td><button className="btn line sm" disabled={busy||!cards.length} onClick={e=>{e.stopPropagation();review();}}>Review</button></td>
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
  const {state,reload}=useLoad(decks.rows.length?JSON.stringify([root,stamp,decks.rows.map(d=>d.page_id)]):null,
    ()=>Promise.all(decks.rows.map(d=>studyApi.deck(client,d.page_id))));
  const data=state.value??[];
  const first=data.find(d=>d.due)||data.find(d=>d.cards.some(c=>!c.suspended));
  const start=async(deck:KbDeckView,short=false)=>{
    if(busy){return;}
    setBusy(true);
    setError(await study(deck.page_id,short||!deck.due?'all':'due',short?deck.cards.filter(c=>!c.suspended).slice(0,5).map(c=>c.id):undefined));
    setBusy(false);
  };
  useEffect(()=>{
    const key=(e:KeyboardEvent)=>{
      if(e.key==='Enter'&&e.target===document.body&&!document.querySelector('[role=dialog]')&&first&&!creating){void start(first);}
    };
    window.addEventListener('keydown',key);
    return ()=>window.removeEventListener('keydown',key);
  });
  return <section className="pg" aria-label="Study overview" data-pane="center"><div className="pg-in sm-pg">
    <header className="pg-head"><div><h1 className="pg-title">Study</h1><div className="pg-meta"><span>{animals?'Your animals keep you company':'A little every day keeps the curve flat'}</span></div></div>
      <button className="btn line sm" onClick={()=>setCreating(true)}><PaperIcon name="plus"/>New deck</button></header>
    {creating&&<NewDeck onClose={()=>setCreating(false)}/>}
    {state.load==='error'&&<p role="alert">{state.error} <Button onClick={reload}>Try again</Button></p>}
    {error&&<p role="alert">{error}</p>}
    <div className="sm-bento s50b">
      <section className="sm-card s50-now">
        {first?<><div className="s50-now__t"><span className="s50-now__n tnum">{first.due}</span><div><b>{first.due===1?'card is':'cards are'} ready for you</b><small>{first.title} · about {plural(Math.ceil(first.due/2),'minute')}</small></div></div>
          <div className="s50-now__acts"><button className="btn accent lg" disabled={busy} onClick={()=>void start(first)}><PaperIcon name="play"/>{first.due?'Start':'Review all'}<kbd>↵</kbd></button><button className="btn line lg" disabled={busy} onClick={()=>void start(first,true)}>Just 5 cards</button></div></>
          :decks.loaded&&!decks.rows.length?<><h2>Make your first deck</h2><p className="t-meta">Choose pages or materials and preview the cards before saving them here.</p><div className="s50-now__acts"><button className="btn accent lg" onClick={()=>setCreating(true)}>New deck</button></div></>
          :state.load==='loading'||decks.loading?<Spinner label="Reading the deck"/>:<p>Nothing to review now.</p>}
        {animals&&<div className="s50-now__pet" data-perch="auto" data-size="12" data-cell="3" data-seed="7" aria-hidden="true"/>}
      </section>
      <Activity root={root} animals={animals}/><Schedule decks={data}/>
    </div>
    <div className="pg-sec"><h2>Decks</h2></div>
    {decks.error&&<p role="alert">{decks.error} <Button onClick={decks.reload}>Try again</Button></p>}
    {data.length?<div className="tbl-wrap"><table className="tbl sm-table"><thead><tr><th>Deck</th><th className="num">Cards</th><th className="num">Due</th><th>Recall</th><th>Next</th><th>Made from</th><th/></tr></thead>
      <tbody>{data.map(d=><DeckRow key={d.page_id} deck={d} review={()=>void start(d)} busy={busy}/>)}</tbody></table></div>:decks.loaded&&!decks.rows.length&&<p className="t-meta">Saved decks appear here.</p>}
    <PageControls label="Decks" page={decks}/>
    <div className="pg-sec"><h2>Tests</h2><span className="t-meta">Questions written from your wiki</span></div>
    {tests.error&&<p role="alert">{tests.error} <Button onClick={tests.reload}>Try again</Button></p>}
    <div className="sm-tests">{tests.rows.map(t=><button key={t.page_id} className="sm-test" onClick={()=>open({type:'page',id:t.page_id})}><span className="t"><b>{t.title}</b></span></button>)}</div>
    {tests.loaded&&!tests.rows.length&&<p className="t-meta">Ask an agent for a test from your materials, then save it to Study.</p>}
    <PageControls label="Tests" page={tests}/>
  </div></section>;
}
