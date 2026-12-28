import { useEffect } from 'react';
import { go, Icon } from '../core';
import { seeProblems, useProblems } from '../materials/problems';
import { dismiss } from '../materials/queue';
import { plural } from '../reference/core';

/** One notice for all of them, whatever went wrong. */
export function Problems() {
  const {found, refused, total, ready} = useProblems(true);
  useEffect(() => {if (ready) {seeProblems(total);}}, [ready, total]);
  if (!total) {return null;}
  return <section className="nb-sec" id="nb-problems">
    <div className="pg-sec"><h2>Problems</h2><span className="nb-count tnum">{total}</span>
      <span className="t-meta">{plural(total, 'file stopped and needs you', 'files stopped and need you')}</span></div>
    <ol className="nb-queue">
      {found.map(({id, label, count}) => <li className="nb-q" key={id} data-tone="danger">
        <i className="nb-q__dot" aria-hidden="true"/>
        <span className="nb-q__t"><b>{label}</b><span>{plural(count, 'material', 'materials')} · open one to see the reason and try again</span></span>
        <span/>
        <div className="nb-q__acts"><button type="button" className="btn fill sm" onClick={() => go('materials', {st:id})}>Show</button></div>
      </li>)}
      {refused.map(row => <li className="nb-q" key={row.key} data-tone="danger">
        <i className="nb-q__dot" aria-hidden="true"/>
        <span className="nb-q__t"><b>{row.name}</b><span title={row.info}>{row.info ?? 'Not added'}</span></span>
        <span/>
        <div className="nb-q__acts">
          {row.retry && <button type="button" className="btn fill sm" onClick={row.retry}>Retry</button>}
          <button type="button" className="ib sm" aria-label={'Dismiss ' + row.name} onClick={() => dismiss(row.key)}><Icon name="x"/></button></div>
      </li>)}
    </ol>
  </section>;
}
