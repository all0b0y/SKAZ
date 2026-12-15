import { useState } from 'react';
import { Dialog, Icon } from '../core';
import type { KbDateWindow } from '../types';

export type Years = {from:number; to:number};
export const labelYears = ({from,to}: Years) => from === to ? String(from) : from + '–' + to;
export function dateWindow(years:Years): KbDateWindow {
  return {from_date:String(years.from).padStart(4,'0') + '-01-01', to_date:String(years.to).padStart(4,'0') + '-12-31', unknown:'separate'};
}

export function YearFilter({value, change}: {value?:Years; change:(next?:Years)=>void}) {
  const [open, show] = useState(false);
  const [error, setError] = useState('');
  function apply(next?:Years) {
    change(next);
    show(false);
  }
  return <>
    <button type="button" className="chip" aria-label="Filter by year" aria-haspopup="dialog"
      onClick={() => {setError(''); show(true);}}>
      <Icon name="calendar-days"/>{value ? labelYears(value) : 'Year'}<Icon name="chevron-down"/>
    </button>
    {open && <Dialog title="Filter by year" onClose={() => show(false)}>
      <form onSubmit={event => {
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        const from = Number(data.get('from')), to = Number(data.get('to'));
        if (from > to) {setError('From year must come before or match To year.'); return;}
        apply({from,to});
      }}>
        <div style={{display:'flex',gap:8}}>
          {(['from','to'] as const).map(key => <label key={key} style={{flex:1}}>
            {key === 'from' ? 'From year' : 'To year'}
            <span className="field line"><input name={key} type="number" required min={1} max={9999}
              defaultValue={value?.[key]} onChange={() => setError('')}/></span>
          </label>)}
        </div>
        {error && <p role="alert">{error}</p>}
        <div className="dialog__foot">
          {value && <button type="button" className="btn ghost" onClick={() => apply()}>Clear</button>}
          <button type="button" className="btn ghost" onClick={() => show(false)}>Cancel</button>
          <button type="submit" className="btn fill">Apply</button>
        </div>
      </form>
    </Dialog>}
  </>;
}
