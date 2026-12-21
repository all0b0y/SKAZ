import { useEffect, useState } from 'react';
import { desktop, flushTimings, get } from '../core';
import { AnimalLoader } from '../shared/AnimalLoader';
import './workLog.css';

const stages = new Map([
  ['P08', 'Sending'],
  ['P09', 'Preparing context'],
  ['P10', 'Dispatch to agent start'],
  ['P11', 'Waiting for the first word'],
  ['P12', 'Showing the first word'],
  ['P13', 'SKAZ time to first word'],
  ['P14', 'Stopping the answer'],
  ['P15', 'Resuming after a decision'],
  ['P34', 'Send to first visible text'],
  ['P36', 'Send to final answer'],
  ['P38', 'Send to agent start'],
]);
const agents = new Map([
  ['codex', 'Codex'], ['hermes', 'Hermes'], ['opencode', 'OpenCode'], ['claude', 'Claude Code'],
]);
const clock = new Intl.DateTimeFormat('en-GB', {hour:'2-digit', minute:'2-digit', second:'2-digit'});

function label(metric: string) {
  const [code, suffix] = metric.split('.');
  const stage = stages.get(code ?? '');
  if (!stage) { return undefined; }
  const agent = agents.get(suffix ?? '');
  return agent ? stage + ', ' + agent : stage;
}

type Row = {at:number; ms:number; name:string; outcome:string; metric?:string; detail?:string};
type Attempt = {at_ms:number; elapsed_ms:number; operation:string; provider:string; outcome:string; status?:number; retrying?:boolean};
const providers = new Map([['openrouter','OpenRouter'],['openai','OpenAI'],['groq','Groq'],['deepgram','Deepgram']]);

// Render only known technical labels, never raw messages, model names or request metadata.
function attempts({entries}:{entries:Array<Attempt>}):Array<Row> {
  return entries.flatMap(entry => {
    const {at_ms:at,elapsed_ms:ms,status} = entry;
    if (!Number.isSafeInteger(at) || at < 0 || at > 8.64e15 || !Number.isFinite(ms) || ms < 0) {return [];}
    const operation = entry.operation === 'provider audio transcription' ? 'Transcription' : 'Provider request';
    const provider = providers.get(entry.provider);
    const outcome = entry.retrying ? 'Retrying' : entry.outcome === 'ok' ? 'Finished' :
      entry.outcome === 'cancelled' ? 'Cancelled' : 'Failed' +
        (status && Number.isInteger(status) && status >= 400 && status <= 599 ? ' · ' + status : '');
    return [{at,ms,name:provider ? operation + ', ' + provider : operation,outcome}];
  });
}

export default function WorkLog() {
  const [rows, setRows] = useState<Array<Row>>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    flushTimings();
    const timings = desktop.readTimings().then(items => items?.flatMap(({at,metric,ms,turn}) => {
      const name = label(metric);
      const detail = turn && [turn.queued && 'BB queue', 'Start ' + turn.startMs + ' ms',
        turn.firstMs !== undefined && 'First text ' + turn.firstMs + ' ms', 'Completed ' + turn.doneMs + ' ms']
        .filter(Boolean).join(' · ');
      return name ? [{at,metric,ms,name,detail,outcome:'Finished'}] : [];
    }));
    const backend = get<{entries:Array<Attempt>}>('/logs',{limit:80}).then(attempts);
    void Promise.allSettled([timings,backend]).then(([local,remote]) => {
      if (!active) {return;}
      const saved = local.status === 'fulfilled' ? local.value : undefined;
      const requests = remote.status === 'fulfilled' ? remote.value : undefined;
      setFailed(!saved || !requests);
      setRows([...(saved ?? []),...(requests ?? [])].sort((a,b) => b.at - a.at).slice(0,80));
    });
    return () => {active = false;};
  }, []);
  if (!rows) {return <AnimalLoader size="panel" label="Loading activity log…"/>;}
  return <>
  {failed && <p role="alert" className="s51-sub">Unable to read the full activity log.</p>}
  {!!rows.length && <table className="m54-log" aria-label="Activity log"><tbody>
    {rows.map(({at, metric, ms, name, outcome, detail}, i) => <tr key={at + name + i}>
      <td title={new Date(at).toLocaleString()}>{clock.format(at)}</td>
      <td title={metric}>{name}{detail && <div className="s51-sub">{detail}</div>}</td>
      <td>{outcome}</td>
      <td title={ms + ' ms'}>{ms < 100 ? ms + ' ms' : (ms / 1000).toFixed(1) + ' s'}</td>
    </tr>)}
  </tbody></table>}
  </>;
}
