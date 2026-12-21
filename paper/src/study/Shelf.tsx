import { useEffect, useRef, useState } from 'react';
import { Aside, get, go, Icon, invalidate, report, send, toast, useData } from '../core';
import { AnimalLoader } from '../shared/AnimalLoader';
import type { KbDeckView, KbStudyDeckStats, KbStudySettings, KbStudyShelfEntry } from '../types';
import { recall } from './Dashboard';

export type Entry = KbStudyShelfEntry & {cards: number; last_correct: number | null; last_total: number | null; last_finished: string | null};
const size = 36;
const selectionSize = 100;
type Section = 'decks' | 'tests' | 'archived';
function changed() {
  return new Error('The study list changed. Reload and try again.');
}
function sameNext(expected:KbStudyShelfEntry, page:Array<KbStudyShelfEntry>) {
  const actual = page[0];
  return !!actual && actual.page_id === expected.page_id && actual.title === expected.title;
}
function fetchBatch(section: Section, last?: Entry) {
  return get<Array<Entry>>('/kb/paper/study/section', {
    section, limit: size + 1, after_key:last?.title, after_id:last?.page_id,
  });
}
export function useShelf(section: Section) {
  const first = useData('study:shelf:' + section, () => fetchBatch(section));
  const [extra, setExtra] = useState<{first: Array<Entry>; pages: Array<Entry>; next?: Entry}>();
  const pending = useRef(false);
  const batch = first.data && first.data === extra?.first ? extra : undefined;
  const nextRow = batch ? batch.next : first.data?.[size];
  const rows = batch?.pages ?? first.data?.slice(0, size) ?? [];
  const [failure, failed] = useState<{root:Array<Entry>; error:Error; refresh:boolean}>();
  const error = first.error ?? (failure?.root === first.data ? failure?.error : undefined);
  async function next() {
    if (!first.data || !nextRow || pending.current || first.loading) {return;}
    pending.current = true;
    try {
      const batch = await fetchBatch(section, rows.at(-1));
      if (!sameNext(nextRow,batch)) {
        failed({root:first.data, error:changed(), refresh:true});
        return;
      }
      setExtra({first: first.data, pages: [...rows, ...batch.slice(0, size)], next:batch[size]});
      failed(undefined);
    } catch (error_) { failed({root:first.data,error:error_ instanceof Error ? error_ : new Error('Could not load more'),refresh:false}); }
    finally { pending.current = false; }
  }
  return {section, root:first.data, rows, nextRow, error, ready:!!first.data && !first.loading && !error,
    tail: error ? <button type="button" className="btn ghost sm" onClick={first.error || failure?.refresh ? first.reload : () => void next()}>
      {error.message} · Retry</button> : nextRow ? <More key={rows.length} load={() => void next()}/> : null};
}

// Use the same title/ID cursor as the visible shelf. The lighter section
// endpoint skips scores and card counts for rows that will never be mounted.
export async function collectShelf(shelves: Array<ReturnType<typeof useShelf>>, main:boolean, signal:AbortSignal) {
  const selected = new Map<string,KbStudyShelfEntry>();
  const seen = new Set<string>();
  for (const shelf of shelves) {
    if (!shelf.ready) {throw shelf.error ?? new Error('Wait for the study list to load.');}
    let rows:Array<KbStudyShelfEntry> = shelf.rows;
    let next:KbStudyShelfEntry|undefined = shelf.nextRow;
    for (;;) {
      signal.throwIfAborted();
      for (const row of rows) {
        if (seen.has(row.page_id)) {throw changed();}
        seen.add(row.page_id);
        if (!main || shelf.section !== 'archived' || row.kind === 'deck') {selected.set(row.page_id,row);}
      }
      if (!next) {break;}
      const last = rows.at(-1);
      if (!last) {throw changed();}
      const page = await get<Array<KbStudyShelfEntry>>('/kb/study-library/section', {
        section:shelf.section, limit:selectionSize + 1, after_key:last.title, after_id:last.page_id,
      });
      signal.throwIfAborted();
      if (!sameNext(next,page)) {throw changed();}
      rows = page.slice(0,selectionSize);
      next = page[selectionSize];
    }
  }
  return selected;
}

function More({load}: {load: () => void}) {
  const node = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const observer = new IntersectionObserver(entries => {
      if (entries.some(e => e.isIntersecting)) {load();}
    }, {rootMargin:'240px 0px'});
    if (node.current) {observer.observe(node.current);}
    return () => observer.disconnect();
  }, [load]);
  return <div ref={node} aria-hidden="true" style={{height:1}}/>;
}

function ManualEntry({id, close}: {id:string; close:()=>void}) {
  const [question, setQuestion] = useState('');
  const [answer, setAnswer] = useState('');
  const [busy, setBusy] = useState(false);
  async function save() {
    if (!question.trim() || !answer.trim() || busy) {return;}
    setBusy(true);
    try {
      await send('POST', '/kb/paper/study/decks/' + id + '/cards', {question, answer});
      invalidate('study');
      toast('Card added', 'ok');
      close();
    } catch (error) { report(error); setBusy(false); }
  }
  return <form className="sm-aside__acts" style={{flexWrap:'wrap'}} onSubmit={e => { e.preventDefault(); void save(); }}>
    <input className="w51nd__name" style={{width:'100%'}} value={question} onChange={e => setQuestion(e.target.value)}
      autoFocus placeholder="Question" aria-label="Question" maxLength={1000} disabled={busy}/>
    <input className="w51nd__name" style={{width:'100%'}} value={answer} onChange={e => setAnswer(e.target.value)}
      placeholder="Answer" aria-label="Answer" maxLength={5000} disabled={busy}/>
    <button type="submit" className="btn fill" disabled={!question.trim() || !answer.trim() || busy}>Add card</button>
    <button type="button" className="btn ghost" onClick={close} disabled={busy}>Cancel</button>
  </form>;
}

export function DeckAside({id, entry, stats, settings, start, close, pending}: {
  id:string; entry?:Entry; stats?:KbStudyDeckStats; settings?:KbStudySettings;
  start:()=>void; close:()=>void; pending:boolean;
}) {
  const deck = useData('study:deck:' + id, () => get<KbDeckView>('/kb/study/decks/' + id));
  const [writing, change] = useState(false);
  const [limit, show] = useState(30);
  const cards = deck.data?.cards ?? [];
  const archived = !!entry?.archived_at;
  const due = stats?.due ?? deck.data?.due;
  async function restore() {
    try {
      await send('POST', '/kb/study-library/' + id + '/unarchive');
      invalidate('study');
      close();
    } catch (error) { report(error); }
  }
  return <Aside onClose={close}>
    <div className="as-head"><span className="where">Deck</span><button type="button" className="ib sm" onClick={close} aria-label="Close"><Icon name="x"/></button></div>
    <div className="as-body sm-aside">
      <h2 className="t-h2">{deck.data?.title ?? entry?.title}</h2>
      {deck.error && <p role="alert">{deck.error.message}<button type="button" className="btn ghost sm" onClick={deck.reload}>Retry</button></p>}
      <dl className="sm-kv">
        <div><dt>Cards</dt><dd>{deck.data ? cards.length : stats?.cards ?? '—'}</dd></div>
        <div><dt>Due</dt><dd>{due || '—'}</dd></div>
        <div><dt>Recall</dt><dd>{recall(stats?.retention)}</dd></div>
        <div><dt>New / day</dt><dd>{settings?.new_per_day ?? '—'}</dd></div>
      </dl>
      {!!stats?.sources.length && <><h4 className="ov-h">Made from</h4>
        <div className="ov-list">{stats.sources.map(source => <button type="button" key={source.material_id} className="ref" onClick={() => go('materials', {m:source.material_id})}>
          <Icon name="file-text"/><span className="t">{source.title}</span><span className="m">Material</span>
        </button>)}</div></>}
      <h4 className="ov-h">Cards</h4>
      {!deck.data && !deck.error && <AnimalLoader size="panel" label="Loading cards…"/>}
      <ol className="sm-cards">{cards.slice(0, limit).map(card => <li key={card.id}><b>{card.question}</b><span>{card.answer}</span></li>)}</ol>
      {cards.length > limit && <><p className="t-meta">{cards.length - limit} more in the full deck.</p><More key={limit} load={() => show(limit + 30)}/></>}
      {writing ? <ManualEntry id={id} close={() => change(false)}/> : <div className="sm-aside__acts">
        {archived ? <button type="button" className="btn line" onClick={() => void restore()}><Icon name="archive-restore"/>Restore</button> :
          <button type="button" className="btn fill" disabled={pending || !cards.length} onClick={start}><Icon name="play"/>Review this deck</button>}
        <button type="button" className="btn ghost" disabled={!deck.data} onClick={() => change(true)}>Add cards</button>
      </div>}
    </div>
  </Aside>;
}
