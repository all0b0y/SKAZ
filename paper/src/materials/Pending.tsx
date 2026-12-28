import { AnimalLoader } from '../shared/AnimalLoader';
import { Icon, addMaterial } from '../core';
import { active, dismiss, problem, useQueue } from './queue';

/** Files that are not materials yet: waiting, being saved, or refused. Everything else has its own row. */
export function Pending({folderId}: {folderId?: string}) {
  const rows = useQueue().filter(row => !row.id && (active(row) || problem(row) || row.cancelled) && (!folderId || row.folderId === folderId));
  if (!rows.length) {return null;}
  const busy = rows.some(active);
  return <section className="m50b" aria-label="Adding materials">
    <h3 className="m50b__h">{busy ? <><AnimalLoader size="inline"/> Adding</> : 'Not added'}</h3>
    <ul className="m50b__l">{rows.map(row => <li className="m50b__o" key={row.key} data-stage={row.stage}>
      <span className="m50b__k"><Icon name={problem(row) ? 'triangle-alert' : 'file-text'}/></span>
      <span className="t"><b>{row.name}</b><small role={problem(row) ? 'alert' : undefined}>{row.info ?? (row.stage === 'waiting' ? 'Waiting' : 'Saving')}</small></span>
      <span className="m50b__a">
        {row.stage === 'waiting' && row.cancel && <button type="button" className="btn ghost sm" onClick={row.cancel}>Cancel</button>}
        {!active(row) && <button type="button" className="btn ghost sm" onClick={row.retry ?? (() => {dismiss(row.key);addMaterial(row.folderId);})}>
          {row.retry ? 'Retry' : 'Add again'}</button>}
        {!active(row) && <button type="button" className="ib sm" aria-label={'Dismiss ' + row.name} onClick={() => dismiss(row.key)}><Icon name="x"/></button>}
      </span>
    </li>)}</ul>
  </section>;
}
