import { AnimalLoader } from '../shared/AnimalLoader';
import { isPageHidden } from '../shared/visibility';
import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { Icon, addMaterial, go, notifyResult } from '../core';
import { changed } from './actions';
import type { Removal } from './actions';
import { RemovalDialog } from './Controls';
import { readActive } from './ingestion';
import type { Track } from './ingestion';

declare global {
  interface WindowEventMap {
    'paper:intake-status': CustomEvent<Track>;
    'paper:materials-deleted':CustomEvent<Array<string>>;
    'paper:remove-materials': CustomEvent<Removal>;
  }
}

const active = (row: Track) => row.stage === 'reading' || row.stage === 'waiting' || row.stage === 'saving';
const unresolved = (row:Track) => row.stage==='failed' || row.stage==='review' || row.stage==='rejected';
const units = (n: number) => n + (n === 1 ? ' material' : ' materials');

const TrayRow = memo(function TrayRow({row, dismiss}: {row: Track; dismiss:(key:string)=>void}) {
  const running = active(row);
  const pct = running ? row.progress : 100;
  const status = {waiting:'Waiting',saving:'Saving',reading:'Reading',failed:'Couldn’t read',done:'Ready',
    duplicate:'Already added',rejected:'Not added',review:'Saved'}[row.stage];
  return <li className={running ? 'it-r' : 'it-r is-done'} data-id={row.id} data-job={row.jobId} data-stage={row.stage}
    style={{contentVisibility: 'auto', containIntrinsicSize: 'auto 29px'}}>
    <span className="it-n" title={row.name}>{row.name}</span>
    <span className="it-s" title={row.info}>
      {running ? <>{row.info || status}{typeof pct === 'number' && <> · <span className="tnum">{pct}%</span></>}</>
        : <>{status} {row.id && !row.missing && <button type="button" className="ai-a" onClick={() => go('materials', {m: row.id})}>Open</button>}</>}
      {row.stage==='waiting' && row.cancel && <button type="button" className="ai-a" onClick={row.cancel}>Cancel</button>}
      {row.retry && <button type="button" className="ai-a" onClick={row.retry}>Retry</button>}
      {unresolved(row) && !row.id && !row.retry && <button type="button" className="ai-a"
        onClick={()=>addMaterial(row.folderId)}>Add again</button>}
      {unresolved(row) && <button type="button" className="ib sm" aria-label={'Dismiss '+row.name}
        onClick={()=>dismiss(row.key)}><Icon name="x"/></button>}
    </span>
    {unresolved(row) && row.info && <small className="ai-bad" style={{gridColumn: '1 / -1'}}>{row.info}</small>}
    <span className="it-dots" aria-hidden="true">
      {Array.from({length: 24}, (_, i) => <i key={i} className={i * 100 < (pct ?? 0) * 24 ? 'on' : undefined}/>)}
    </span>
  </li>;
});

export function IntakeTray() {
  const [rows, setRows] = useState<Array<Track>>([]);
  const [min, setMin] = useState(false);
  const [archived, setArchived] = useState(false);
  const [pollFailed, setPollFailed] = useState(false);
  const retry = useRef<()=>void>();
  const attempts = useRef(0);
  const [removal, setRemoval] = useState<Removal>();
  const panel = useRef<HTMLElement>(null);
  const pending = useRef(new Map<string, Track>());
  useEffect(() => {
    const queue = pending.current;
    let frame = 0;
    function receive(event: CustomEvent<Track>) {
      const row = event.detail;
      queue.set(row.key, row);
      if (frame) {return;}
      frame = requestAnimationFrame(() => {
        frame = 0;
        const batch = [...queue.values()];
        queue.clear();
        setRows(old => {
          const existing = new Map(old.map(item => [item.key, item]));
          if (!old.some(active) && !batch.some(item => existing.has(item.key))) {
            for (const row of old) {if (!unresolved(row)) {existing.delete(row.key);}}
          }
          for (const update of batch) {existing.set(update.key, update);}
          return [...existing.values()];
        });
        setArchived(false);
        if (batch.some(item => item.stage === 'waiting')) {setMin(false);}
      });
    }
    function remove(event: CustomEvent<Removal>) { setRemoval(event.detail); }
    function retire(event:WindowEventMap['paper:materials-deleted']) {
      const ids=new Set(event.detail);
      for (const row of queue.values()) {if (row.id && ids.has(row.id)) {queue.delete(row.key);}}
      setRows(old=>old.some(row=>row.id && ids.has(row.id)) ? old.filter(row=>!row.id || !ids.has(row.id)) : old);
    }
    function reset() {
      cancelAnimationFrame(frame);
      frame=0;
      queue.clear();
      setRows([]);
      setRemoval(undefined);
      setPollFailed(false);
      attempts.current=0;
    }
    window.addEventListener('paper:materials-deleted',retire);
    window.addEventListener('paper:library-changed',reset);
    window.addEventListener('paper:intake-status', receive);
    window.addEventListener('paper:remove-materials', remove);
    return () => {
      cancelAnimationFrame(frame);
      queue.clear();
      window.removeEventListener('paper:materials-deleted',retire);
      window.removeEventListener('paper:library-changed',reset);
      window.removeEventListener('paper:intake-status', receive);
      window.removeEventListener('paper:remove-materials', remove);
    };
  }, []);
  const left = rows.filter(active).length;
  const lastNotice=useRef(new Set<string>());
  useEffect(() => {
    if (left) {lastNotice.current.clear();return;}
    const completed=rows.some(row=>!lastNotice.current.has(row.key));
    lastNotice.current=new Set(rows.map(row=>row.key));
    if (!completed) {return;}
    if (rows.some(unresolved)) {notifyResult(true);}
    else if (rows.some(row => row.stage === 'done')) {notifyResult();}
  }, [rows, left]);
  useEffect(() => {
    const queue = rows.filter(row => row.stage === 'reading' && row.id);
    let disposed = false;
    let checking = false;
    let timer = 0;
    if (!queue.length) {
      attempts.current=0;
    }
    async function refresh() {
      if (checking || disposed || !queue.length) {return;}
      clearTimeout(timer);
      checking=true;
      try {
        const updated = await readActive(queue);
        if (disposed) {return;}
        attempts.current=0;
        setPollFailed(false);
        const byKey = new Map(updated.map(row => [row.key, row]));
        setRows(list => list.map(row => byKey.get(row.key) ?? row));
        if (updated.some(row => !active(row))) {changed();}
      } catch {
        if (disposed) {return;}
        attempts.current++;
        setPollFailed(true);
        checking=false;
        schedule();
      }
    }
    function schedule() {
      clearTimeout(timer);
      if (checking || isPageHidden()) {return;}
      if (queue.length) {
        timer=window.setTimeout(()=>void refresh(),Math.min(30_000,2500 * 2 ** attempts.current));
      } else if (rows.length && !left && rows.every(row => row.stage === 'done')) {
        timer = window.setTimeout(() => {
          if (panel.current?.matches(':hover,:focus-within')) {schedule();}
          else {setRows([]);}
        }, 9000);
      }
    }
    retry.current=()=>void refresh();
    schedule();
    document.addEventListener('paper-visibility', schedule);
    return () => {
      disposed = true;
      retry.current=undefined;
      clearTimeout(timer);
      document.removeEventListener('paper-visibility', schedule);
    };
  }, [rows, left]);
  const issues=rows.filter(unresolved);
  const dismiss=useCallback((key:string)=>setRows(list=>list.filter(row=>row.key!==key)),[]);
  function close() {
    setArchived(!!issues.length);
    setRows(issues);
    setMin(false);
  }
  const folder = rows[0]?.folder;
  const where = rows.every(row => row.folder === folder) ? '«' + folder + '»' : 'your library';
  const complete = new Set(rows.filter(row => row.stage === 'done' || row.stage==='review').map(row=>row.id ?? row.key)).size;
  const known = rows.every(row => !active(row) || typeof row.progress === 'number');
  const percent = known && rows.length ? Math.round(rows.reduce((sum, row) => sum + (active(row) ? row.progress ?? 0 : 100), 0) / rows.length) : null;
  return <>
    {removal && <RemovalDialog removal={removal} close={() => setRemoval(undefined)}/>}
    {archived && !!issues.length && <button type="button" className="btn it-restore"
      onClick={()=>setArchived(false)}>Import issues · {issues.length}</button>}
    {!archived && !!rows.length && <section ref={panel} className="it-tray" role="status" aria-label="Adding materials" data-done={!left}>
      <div className="it-head">
        {!!left && <AnimalLoader size="inline"/>}
        <div className="it-ht">
          <b>{left ? 'Reading ' + units(left) : !complete && issues.length ? 'Import issues · '+issues.length :
            !complete ? 'Already in your library' : units(complete) + ' added'}</b>
          <small>{left ? 'into ' + where + ' · you can keep working' : 'in ' + where}</small>
        </div>
        <span className="it-pct tnum" aria-hidden="true">{left && percent !== null ? percent + '%' : ''}</span>
        <button type="button" className="ib sm" aria-label={min ? 'Show details' : 'Hide details'} aria-expanded={!min}
          onClick={() => setMin(!min)}><Icon name={min ? 'chevron-down' : 'minus'}/></button>
        {!left && <button type="button" className="ib sm" aria-label="Close" onClick={close}><Icon name="x"/></button>}
      </div>
      {pollFailed && !!left && <p className="it-failure" role="alert">Couldn’t check progress. Retrying… <button
        type="button" className="ai-a" onClick={()=>retry.current?.()}>Retry</button></p>}
      {!min && <ol className="it-list" style={{maxHeight: '40vh', overflowY: 'auto'}}>
        {rows.map(row => <TrayRow key={row.key} row={row} dismiss={dismiss}/>)}
      </ol>}
    </section>}
  </>;
}
