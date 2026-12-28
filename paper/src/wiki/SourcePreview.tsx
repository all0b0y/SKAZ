import { AnimalLoader } from '../shared/AnimalLoader';
import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { get, go, Icon, openReader, send, toast, useData, useRoute } from '../core';
import { citedLocations, groupCitations, sameLocation } from '../chats/citations';
import type { CitationGroup } from '../chats/citations';
import { position } from '../chats/model';
import type { ReaderTarget } from '../shared/state';
import type { KbCitation, KbEndpoints, KbPassage } from '../types';
import { copy, materialPath } from './data';
import { pageTransformKey, useImageTransform } from './imageTransform';
import { OrientationControls } from './OrientationControls';
import './sourcePreview.css';

const PageCrop = lazy(async () => ({default:(await import('./Figure')).PageCrop}));
type Sources = NonNullable<ReaderTarget['citations']>;
type Props = { sources: Sources; onClose: () => void };
type PageReading = KbEndpoints['POST /kb/materials/{material_id}/pages/{page}/read']['response'];
type Reading = {page:number; pending?:boolean; result?:PageReading; error?:string};

// A second reading can restore missing spaces. Highlight and copy the displayed spelling.
function pageQuote(text: string, quote: string) {
  if (text.includes(quote)) {return quote;}
  const letters = quote.replaceAll(/\s/g,'');
  const start = text.replaceAll(/\s/g,'').indexOf(letters);
  if (start < 0) {return '';}
  let count = 0, from = 0;
  for (const match of text.matchAll(/\S/g)) {
    if (count === start) {from = match.index;}
    if (++count === start + letters.length) {return text.slice(from,match.index + 1);}
  }
  return '';
}

function highlighted(text: string, quote: string) {
  const start = quote ? text.indexOf(quote) : -1;
  return start < 0 ? text : <>{text.slice(0,start)}<mark>{quote}</mark>{text.slice(start+quote.length)}</>;
}

function Locations({ locations, citation, open }: {
  locations: Array<KbCitation>; citation: KbCitation; open: (row:KbCitation) => void;
}) {
  if (!locations.length) {return null;}
  return <div className="s54-pages" role="tablist" aria-label={citation.page === null ? 'Cited moments' : 'Cited pages'}>
    {locations.map((row,i) => {
      const selected = sameLocation(row,citation);
      return <button type="button" role="tab" data-pg={row.page} key={position(row)}
        tabIndex={selected ? 0 : -1} aria-current={selected || undefined} aria-selected={selected}
        onClick={() => open(row)} onKeyDown={event => {
          const step = event.key === 'ArrowLeft' ? -1 : event.key === 'ArrowRight' ? 1 : 0;
          if (!step) {return;}
          event.preventDefault();
          const next = (i+step+locations.length) % locations.length;
          event.currentTarget.parentElement?.querySelectorAll('button')[next]?.focus();
          const target = locations[next];
          if (target) {open(target);}
        }}>{row.page ?? position(row)}</button>;
    })}
  </div>;
}

// D2, sourcePanel. Navigation is per document, while the active quote belongs to a single segment.
export function SourcePreview({ sources, onClose }: Props) {
  const {rows,index} = sources;
  useLayoutEffect(() => {
    if (!sources.chatId) {return;}
    const event = 'paper:scope:' + sources.chatId;
    window.addEventListener(event,onClose);
    return () => window.removeEventListener(event,onClose);
  },[sources.chatId,onClose]);
  const documents = useMemo(() => groupCitations(rows), [rows]);
  const available = documents.filter(doc => doc.rows.some(row => row.available));
  const citation = rows[index];
  const current = available.findIndex(doc => doc.materialId === citation?.material_id);
  const group = available[current];
  if (!citation || !group) {return null;}
  function open(row:KbCitation) {
    openReader('material', row.material_id, row.seg, {...sources,index:rows.indexOf(row)});
  }
  function step(delta:number) {
    const doc = available[(current + delta + available.length) % available.length];
    const first = doc?.rows.find(row => row.available);
    if (first) {open(first);}
  }
  return <>
    <div className="as-head"><span className="where">Source {group.number} of {documents.length}</span>
      <button type="button" className="ib sm" data-tip="Previous source" data-tip-pos="below" aria-label="Previous source"
        disabled={available.length < 2} onClick={() => step(-1)}><Icon name="chevron-left" /></button>
      <button type="button" className="ib sm" data-tip="Next source" data-tip-pos="below" aria-label="Next source"
        disabled={available.length < 2} onClick={() => step(1)}><Icon name="chevron-right" /></button>
      <button type="button" className="ib sm" data-tip="Close" data-tip-pos="below" aria-label="Close" onClick={onClose}><Icon name="x" /></button>
    </div>
    <Passage key={group.materialId} group={group} citation={citation} open={open} sources={sources} onClose={onClose} />
  </>;
}

function Passage({ group, citation, open, sources, onClose }: Props & {
  group:CitationGroup; citation:KbCitation; open:(row:KbCitation) => void;
}) {
  const {chatId,answerId} = sources;
  const {material_id:id,seg,page} = citation;
  const {s} = useRoute();
  const [reading,setReading] = useState<Reading>();
  const body = useRef<HTMLDivElement>(null);
  const {data,error:loadError} = useData('materials:preview:' + id + ':' + seg,
    () => get<KbPassage>(materialPath(id) + '/passage',{seg}));
  const locations = citedLocations(group);
  const fragments = data?.fragments.filter(f => page === null || f.page === page) ?? [];
  const hit = fragments.find(f => f.seg === seg);
  const title = data?.title ?? citation.material_title ?? '';
  const active = reading?.page === page ? reading : undefined;
  const result = active?.result;
  const poor = page !== null && (result?.poorly_read ?? data?.poorly_read);
  const snapshot = poor && data?.illustrated;
  const orient = useImageTransform(snapshot && page !== null ? pageTransformKey(id, page) : undefined);
  const description = page === null ? citation.by : poor ? 'page ' + page :
    'cited on ' + locations.length + (locations.length === 1 ? ' page' : ' pages');
  const by = [citation.year,description].filter(Boolean).join(' · ');
  const quote = hit ? pageQuote(result?.text ?? hit.text,citation.quote?.trim() || hit.text.trim()) : '';
  const at = position(citation);
  useEffect(() => {
    const buttons = [...document.querySelectorAll<HTMLButtonElement>('button.kb-cite[data-material]')].filter(button =>
      !button.disabled && button.dataset.material === id && button.dataset.seg === String(seg) &&
      (!answerId || button.dataset.answerId === answerId));
    buttons.forEach(button => button.classList.add('is-active'));
    return () => {buttons.forEach(button => button.classList.remove('is-active'));};
  }, [answerId,id,seg]);
  useLayoutEffect(() => {
    const box = body.current;
    if (!box) {return;}
    const target = box.querySelector('mark') ?? box.querySelector('.is-cited');
    box.scrollTop = 0;
    if (target) {
      const top = target.getBoundingClientRect().top - box.getBoundingClientRect().top;
      box.scrollTop = Math.max(0,top - box.clientHeight / 2);
    }
  }, [hit,result,seg]);
  function ask() {
    if (!quote) {return;}
    if (s === 'wiki') {go('chats',{m:id,title,prompt:`«${quote}»\n`}); return;}
    const accepted = !window.dispatchEvent(new CustomEvent('paper:attach',{cancelable:true,
      detail:{chatId,items:[{id,title}],quote:`«${quote}» (${at}): `}}));
    if (accepted) {onClose();} else {toast('The message field is unavailable.');}
  }
  async function readAgain() {
    if (page === null || reading?.pending) {return;}
    setReading({page,pending:true});
    try {
      const next = await send<PageReading>('POST',materialPath(id) + '/pages/' + page + '/read');
      if (next.poorly_read || !next.text.trim()) {setReading({page,error:'The page is still hard to read.'});}
      else {setReading({page,result:next});}
    } catch (error) {
      setReading({page,error:error instanceof Error ? error.message : 'Couldn’t read the page.'});
    }
  }
  return <>
    <div className="s54-p"><h2 title={title}>{title}</h2>
      {by && <p className="s54-p__by">{by}</p>}
      <Locations locations={locations} citation={citation} open={open} />
      <div className="s54-txt" ref={body}>
        {!data && !loadError && <AnimalLoader size="panel" label="Loading source…"/>}
        {loadError && <p role="alert">{loadError.message}</p>}
        {data && !hit && <p role="alert">Source unavailable</p>}
        {active?.error && <p role="alert">{active.error}</p>}
        {poor && <p className="s54-raw">{snapshot
          ? 'The text of this page was read without spaces, so the page itself is shown.'
          : 'The text of this page was read without spaces.'}</p>}
        {snapshot && page !== null
          ? <div className="b54-pgf">
              <div className="b54-pgf__bar" role="toolbar" aria-label="Page orientation"><OrientationControls small state={orient} /></div>
              <div className="crop"><Suspense fallback={<AnimalLoader size="panel"/>}><PageCrop id={id} page={page} full transform={orient.transform} /></Suspense></div>
            </div>
          : <>
            <span className="pg-n">{page === null ? at : 'Page ' + page}</span>
            {result ? <p className="is-cited">{highlighted(result.text,quote)}</p>
              : fragments.map(f => <p key={f.id} className={f === hit ? 'is-cited' : undefined}>
                {f === hit ? highlighted(f.text,quote) : f.text}</p>)}
          </>}
      </div>
    </div>
    <div className="s54-foot">
      <button type="button" className="btn fill sm" onClick={() => go('materials',{m:id,seg,t:citation.start_ms ?? undefined})}>
        {page === null ? 'Open material' : 'Open at page ' + page}</button>
      {snapshot
        ? <button type="button" className="btn ghost sm" disabled={reading?.pending} onClick={() => void readAgain()}>
          {active?.pending ? <><AnimalLoader size="icon"/> Reading…</> : 'Read the page again'}</button>
        : <>
          <button type="button" className="btn ghost sm" disabled={!quote || (!chatId && s !== 'wiki')} onClick={ask}>Ask about this</button>
          <span className="sp" />
          <button type="button" className="ib sm" data-tip="Copy quote" aria-label="Copy quote" disabled={!quote}
            onClick={() => void copy(quote)}><Icon name="copy" /></button>
        </>}
    </div>
  </>;
}
