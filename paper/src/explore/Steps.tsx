import { useEffect } from 'react';
import { get, go, Icon, useData } from '../core';
import { AnimalLoader } from '../shared/AnimalLoader';
import type { KbDecisions, KbFunnelRun } from '../types';
import { CheckActions } from './ChatPapers';
import { running, stopHint } from './data';
import type { DecisionChoice } from './data';
import { KeyOffer } from './KeyOffer';
import { progress, searchWords, told } from './progress';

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

export function Steps({ run }: { run: KbFunnelRun }) {
  const active = running(run);
  const download = useDownload(run);
  const words = searchWords(run);
  return <ol className="x-steps">{progress(run).map(({ id, label, note: figure, state }) => {
    const note = state === 'now' && download ? download : figure;
    return <li key={id} data-state={state} aria-current={state === 'now' ? 'step' : undefined}>
      {state === 'done' ? <Icon name="check"/> : state === 'now' && active ? <AnimalLoader size="icon"/> : <i aria-hidden="true"/>}
      <span className="t">{label}</span>{note && <span className="n">{note}</span>}
      {id === 'plan' && !!words.length && <span className="x-words">{words.map(word => <span key={word}>{word}</span>)}</span>}
      {id === 'collect' && (run.rounds?.length ?? 0) > 1 && <span className="x-rounds">{run.rounds?.map((round, i) => {
        const { what, note: brought, silent } = told(round, i);
        return <span key={i}>{what} <b>{brought}</b>{silent && ' · ' + silent}</span>;
      })}</span>}
    </li>;
  })}</ol>;
}

type Check = { busy: boolean; resume: (choice?: DecisionChoice) => void };
export function Stopped({ run, busy, resume }: Check & { run: KbFunnelRun }) {
  const hint = stopHint(run.stop_reason);
  const choose = run.decision_choices.length > 0;
  return <div className="x-stop">
    <p><b>{run.state === 'paused' ? 'Search paused' : 'Search failed'}</b>{hint && <span> · {hint}</span>}</p>
    {choose ? <CheckActions checking={false} disabled={busy || !run.checkpoint} check={resume}/> : <div className="x-stop__acts">
      {run.state === 'paused' && run.checkpoint && <button type="button" className="btn line sm" data-act="x-continue" disabled={busy}
        onClick={() => resume()}>Continue</button>}
      {(run.stop_reason === 'provider_unavailable' || run.stop_reason === 'openalex_daily_limit') && <KeyOffer/>}
      {run.stop_reason === 'agent_required' && <button type="button" className="btn ghost sm"
        onClick={() => go('settings', { tab: 'models', row: 'decisions' })}>Settings</button>}
    </div>}
  </div>;
}
