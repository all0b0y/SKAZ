import { useEffect } from 'react';
import type { ReactNode } from 'react';
import { get, go, Icon, useData } from '../core';
import { AnimalLoader } from '../shared/AnimalLoader';
import type { KbDecisions, KbFunnelRun } from '../types';
import { CheckActions } from './ChatPapers';
import { running, stopHint } from './data';
import type { DecisionChoice } from './data';
import { progress } from './progress';

const papers = (n: number) => n + (n === 1 ? ' paper' : ' papers');

/** The first check on this computer may have to fetch its model. */
function useDownload(run: KbFunnelRun) {
  const waits = running(run) && run.stage === 'decision' && run.decision_provider === 'local' && !run.counters.decided;
  const { data, reload } = useData(waits ? 'decisions' : null, () => get<KbDecisions>('/kb/decisions'));
  const local = data?.local;
  const downloading = waits && local?.state === 'downloading';
  useEffect(() => {
    if (!downloading) {return;}
    const timer = setTimeout(reload, 1500);
    return () => clearTimeout(timer);
  }, [downloading, data, reload]);
  return downloading ? 'Downloading the local model' + (local.progress === null ? '…' : ' · ' + Math.round(local.progress * 100) + '%') : undefined;
}

function Steps({ run }: { run: KbFunnelRun }) {
  const active = running(run);
  const download = useDownload(run);
  return <ol className="x-steps">{progress(run).map(({ id, label, note: figure, state }) => {
    const note = state === 'now' && download ? download : figure;
    return <li key={id} data-state={state} aria-current={state === 'now' ? 'step' : undefined}>
      {state === 'done' ? <Icon name="check"/> : state === 'now' && active ? <AnimalLoader size="icon"/> : <i aria-hidden="true"/>}
      <span className="t">{label}</span>{note && <span className="n">{note}</span>}
    </li>;
  })}</ol>;
}

type Check = { busy: boolean; resume: (choice?: DecisionChoice) => void };
function Stopped({ run, busy, resume }: Check & { run: KbFunnelRun }) {
  const hint = stopHint(run.stop_reason);
  const choose = run.decision_choices.length > 0;
  return <div className="x-stop">
    <p><b>{run.state === 'paused' ? 'Search paused' : 'Search failed'}</b>{hint && <span> · {hint}</span>}</p>
    {choose ? <CheckActions checking={false} disabled={busy || !run.checkpoint} check={resume}/> : <div className="x-stop__acts">
      {run.state === 'paused' && run.checkpoint && <button type="button" className="btn line sm" data-act="x-continue" disabled={busy}
        onClick={() => resume()}>Continue</button>}
      {run.stop_reason === 'agent_required' && <button type="button" className="btn ghost sm"
        onClick={() => go('settings', { tab: 'models', row: 'decisions' })}>Settings</button>}
    </div>}
  </div>;
}

type Props = Check & {
  query: string;
  run?: KbFunnelRun;
  again: () => void;
  /** The papers found so far. */
  children: ReactNode;
  empty: boolean;
};

/** One search as a conversation: the goal, what the agent does about it, and what it brought. */
export function Thread({ query, run, again, children, empty, ...check }: Props) {
  const active = !!run && running(run);
  const over = !!run && !active && run.state !== 'paused';
  return <article className="x-th" aria-label={query}>
    <p className="x-goal">{query}</p>
    {run && (over ? <details className="x-work">
      <summary>{run.state === 'error' ? 'Search failed' : run.counters.checked ? 'Looked through ' + papers(run.counters.checked) : 'Search finished'}<Icon name="chevron-down"/></summary>
      <Steps run={run}/>
    </details> : <div className="x-work" role="status"><Steps run={run}/></div>)}
    {run && (run.state === 'paused' || run.state === 'error') && <Stopped run={run} {...check}/>}
    {children}
    {run?.state === 'done' && empty && <p className="x-none">{run.counters.new
      ? 'Nothing left to decide here.' : 'Nothing here that your library doesn’t have yet.'}</p>}
    {over && <button type="button" className="btn ghost sm x-again" data-act="x-again" disabled={check.busy} onClick={again}>
      <Icon name="rotate-cw"/>Search again</button>}
  </article>;
}
