import { AnimalLoader } from '../shared/AnimalLoader';
import { isPageHidden } from '../shared/visibility';
import { memo, useEffect, useRef, useState } from 'react';
import { Icon, go, notifyResult, report } from '../core';
import { changed } from './actions';
import type { Removal } from './actions';
import { RemovalDialog } from './Controls';
import { readActive } from './ingestion';
import type { Track } from './ingestion';

declare global {
  interface WindowEventMap {
    'paper:intake-status': CustomEvent<Track>;
    'paper:remove-materials': CustomEvent<Removal>;
  }
}

const active = (row: Track) => row.stage === 'reading' || row.stage === 'waiting';
const units = (n: number) => n + (n === 1 ? ' material' : ' materials');

const TrayRow = memo(function TrayRow({row}: {row: Track}) {
  const running = active(row);
  const pct = running ? row.progress : 100;
  const status = row.stage === 'failed' ? 'Couldn’t read' : row.stage === 'duplicate' ? 'Already added' : '';
  return <li className={running ? 'it-r' : 'it-r is-done'} data-id={row.id}
    style={{contentVisibility: 'auto', containIntrinsicSize: 'auto 29px'}}>
    <span className="it-n" title={row.name}>{row.name}</span>
    <span className="it-s" title={row.info}>
      {running ? <>{row.info || 'Reading'}{typeof pct === 'number' && <> · <span className="tnum">{pct}%</span></>}</>
        : <>{status} {row.id && <button type="button" className="ai-a" onClick={() => go('materials', {m: row.id})}>Open</button>}</>}
    </span>
    {row.stage === 'failed' && row.info && <small className="ai-bad" style={{gridColumn: '1 / -1'}}>{row.info}</small>}
    <span className="it-dots" aria-hidden="true">
      {Array.from({length: 24}, (_, i) => <i key={i} className={i * 100 < (pct ?? 0) * 24 ? 'on' : undefined}/>)}
    </span>
  </li>;
});

export function IntakeTray() {
  const [rows, setRows] = useState<Array<Track>>([]);
  const [min, setMin] = useState(false);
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
          if (!old.some(active) && !batch.some(item => existing.has(item.key))) {existing.clear();}
          for (const update of batch) {existing.set(update.key, update);}
          return [...existing.values()];
        });
        if (batch.some(item => item.stage === 'waiting')) {setMin(false);}
      });
    }
    function remove(event: CustomEvent<Removal>) { setRemoval(event.detail); }
    window.addEventListener('paper:intake-status', receive);
    window.addEventListener('paper:remove-materials', remove);
    return () => {
      cancelAnimationFrame(frame);
      queue.clear();
      window.removeEventListener('paper:intake-status', receive);
      window.removeEventListener('paper:remove-materials', remove);
    };
  }, []);
  const left = rows.filter(active).length;
  useEffect(() => {
    if (left || !rows.length) {return;}
    if (rows.some(row => row.stage === 'failed')) {notifyResult(true);}
    else if (rows.some(row => row.stage === 'done')) {notifyResult();}
  }, [rows, left]);
  useEffect(() => {
    if (!rows.length) {return;}
    let disposed = false;
    let timer = 0;
    const queue = rows.filter(row => row.stage === 'reading');
    async function refresh() {
      try {
        const updated = await readActive(queue);
        if (disposed) {return;}
        const byKey = new Map(updated.map(row => [row.key, row]));
        setRows(list => list.map(row => byKey.get(row.key) ?? row));
        if (updated.some(row => !active(row))) {changed();}
      } catch (error) {
        if (disposed) {return;}
        report(error);
        setRows(list => list.map(row => row.stage === 'reading'
          ? {...row, stage: 'failed', info: 'Couldn’t check progress.'} : row));
      }
    }
    function schedule() {
      clearTimeout(timer);
      if (isPageHidden()) {return;}
      if (queue.length) {timer = window.setTimeout(() => void refresh(), 2500);}
      else if (!left && rows.every(row => row.stage === 'done')) {timer = window.setTimeout(() => {
        if (!panel.current?.matches(':hover,:focus-within')) {setRows([]);}
      }, 9000);}
    }
    schedule();
    document.addEventListener('paper-visibility', schedule);
    return () => {
      disposed = true;
      clearTimeout(timer);
      document.removeEventListener('paper-visibility', schedule);
    };
  }, [rows, left]);
  const folder = rows[0]?.folder;
  const where = rows.every(row => row.folder === folder) ? '«' + folder + '»' : 'your library';
  const complete = rows.filter(row => row.stage === 'done').length;
  const known = rows.every(row => !active(row) || typeof row.progress === 'number');
  const percent = known && rows.length ? Math.round(rows.reduce((sum, row) => sum + (active(row) ? row.progress ?? 0 : 100), 0) / rows.length) : null;
  return <>
    {removal && <RemovalDialog removal={removal} close={() => setRemoval(undefined)}/>}
    {!!rows.length && <section ref={panel} className="it-tray" role="status" aria-label="Adding materials" data-done={!left}>
      <div className="it-head">
        {!!left && <AnimalLoader size="inline"/>}
        <div className="it-ht">
          <b>{left ? 'Reading ' + units(left) : units(complete) + ' added'}</b>
          <small>{left ? 'into ' + where + ' · you can keep working' : 'in ' + where}</small>
        </div>
        <span className="it-pct tnum" aria-hidden="true">{left && percent !== null ? percent + '%' : ''}</span>
        <button type="button" className="ib sm" aria-label={min ? 'Show details' : 'Hide details'} aria-expanded={!min}
          onClick={() => setMin(!min)}><Icon name={min ? 'chevron-down' : 'minus'}/></button>
        {!left && <button type="button" className="ib sm" aria-label="Close" onClick={() => setRows([])}><Icon name="x"/></button>}
      </div>
      {!min && <ol className="it-list" style={{maxHeight: '40vh', overflowY: 'auto'}}>
        {rows.map(row => <TrayRow key={row.key} row={row}/>)}
      </ol>}
    </section>}
  </>;
}
