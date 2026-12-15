import { useEffect, useState } from 'react';
import type { WorkTiming } from '../../../electron/paperContract';
import { desktop, flushTimings } from '../core';
import './workLog.css';

const stages = new Map([
  ['P08', 'Sending'],
  ['P09', 'Preparing context'],
  ['P10', 'Waiting for the agent to start'],
  ['P11', 'Waiting for the first word'],
  ['P12', 'Showing the first word'],
  ['P13', 'SKAZ time to first word'],
  ['P14', 'Stopping the answer'],
  ['P15', 'Resuming after a decision'],
]);
const agents = new Map([
  ['codex', 'Codex'], ['hermes', 'Hermes'], ['opencode', 'OpenCode'], ['claude', 'Claude Code'],
]);
const clock = new Intl.DateTimeFormat('en-GB', {hour:'2-digit', minute:'2-digit', second:'2-digit'});

function label(metric: string) {
  const [code, suffix] = metric.split('.');
  const stage = stages.get(code ?? '');
  const agent = agents.get(suffix ?? '');
  return agent ? stage + ', ' + agent : stage;
}

export default function WorkLog() {
  const [rows, setRows] = useState<Array<WorkTiming> | null>([]);
  useEffect(() => {
    let active = true;
    flushTimings();
    void desktop.readTimings().then(
      items => {if (active) {setRows(items);}},
      () => {if (active) {setRows(null);}},
    );
    return () => {active = false;};
  }, []);
  if (!rows) {return <p role="alert" className="s51-sub">Unable to read the activity log.</p>;}
  if (!rows.length) {return null;}
  return <table className="m54-log" aria-label="Activity log"><tbody>
    {rows.map(({at, metric, ms}, i) => <tr key={at + metric + i}>
      <td title={new Date(at).toLocaleString()}>{clock.format(at)}</td>
      <td title={metric}>{label(metric)}</td>
      <td>Finished</td>
      <td title={ms + ' ms'}>{ms < 100 ? ms + ' ms' : (ms / 1000).toFixed(1) + ' s'}</td>
    </tr>)}
  </tbody></table>;
}
