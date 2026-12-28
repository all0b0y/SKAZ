import { useState } from 'react';
import { Dialog, get, Icon, invalidate, send, useData } from '../core';
import { AnimalLoader } from '../shared/AnimalLoader';
import type { KbCloudDecisionModels, KbDecisionProviderUpdate, KbDecisions, KbDecisionTest } from '../types';
import { Dropdown, Failure, Row, Seg, State, useJob } from './controls';
import type { Choice, Group } from './controls';
import { choiceKey } from './modelChoices';
import type { ModelPick } from './modelChoices';
import { DecisionDownload, gigabytes, Secret, useDecisions } from './options';

type Provider = KbDecisions['provider'];

const onDisk = (value: KbDecisions) => value.local.state === 'ready' || value.local.state === 'running';

function price(perMillion: number | null) {
  if (perMillion === null) {return undefined;}
  return perMillion === 0 ? 'Free' : '$' + perMillion.toLocaleString('en', {maximumFractionDigits: 3}) + ' per 1M tokens';
}

function LocalModels({value, disabled, choose}: {value: KbDecisions; disabled: boolean; choose: (model: string) => void}) {
  const items = value.local_models.map((model): Choice => [model.id, model.title,
    [model.summary, model.downloaded ? 'on this computer' : gigabytes(model.size_bytes)].join(' · ')]);
  return <Dropdown label="Decision model" value={value.local.model_id} items={items}
    disabled={disabled || value.local.state === 'downloading'} onChange={choose}/>;
}

function CloudModels({value, disabled, choose}: {value: KbDecisions; disabled: boolean; choose: (model: string) => void}) {
  const list = useData('decisions:cloud-models', () => get<KbCloudDecisionModels>('/kb/decisions/cloud-models'));
  const items = (list.data?.models ?? []).map((model): Choice => [model.id, model.name, price(model.price)]);
  return <><Failure {...list}/><Dropdown label="Decision model" value={value.cloud_model} placeholder={value.cloud_model}
    items={items} disabled={disabled || !list.data} onChange={choose}/></>;
}

/** Who answers the wiki's short questions, with which model, and whether that model answers. */
export function Decisions({groups, choices, fallback}: {
  groups: Array<Group>; choices: Map<string, ModelPick>; fallback: ModelPick | undefined;
}) {
  const options = useDecisions();
  const value = options.data;
  const [dialog, setDialog] = useState<'local'|'openrouter_jev'>();
  const [result, setResult] = useState<KbDecisionTest>();
  const { busy, run } = useJob();
  const [checking, setChecking] = useState(false);

  async function check() {
    setChecking(true);
    try {setResult(await send<KbDecisionTest>('POST', '/kb/decisions/test'));}
    finally { setChecking(false); invalidate('decisions'); }
  }
  // A new choice is checked at once, so a model that can't answer is seen here and not in the wiki.
  function change(action: () => Promise<KbDecisions>) {
    run(async () => {
      setResult(undefined);
      const next = await action();
      setDialog(undefined);
      invalidate('decisions');
      invalidate('settings:privacy');
      if (next.provider === 'openrouter_jev' || next.provider === 'subscription' ||
        (next.provider === 'local' && onDisk(next))) {await check();}
    });
  }
  const save = (update: KbDecisionProviderUpdate) => change(() => send<KbDecisions>('PUT', '/kb/decisions/provider', update));
  const chooseLocal = (model: string) => change(() => send<KbDecisions>('PUT', '/kb/decisions/local/model', {model}));
  function choose(provider: Provider) {
    if (!value) {return;}
    if (provider === 'openrouter_jev' || (provider === 'local' && !onDisk(value))) {setDialog(provider);}
    else if (provider === 'subscription') {
      const agent = value.agent ?? fallback;
      if (agent) {save({provider, agent});}
    }
    else {save({provider});}
  }

  if (!value) {return <Failure {...options}/>;}
  const off = busy || options.loading;
  const agent = value.agent;
  const ready = value.provider === 'local' ? onDisk(value) : value.provider !== 'off';
  return <><Failure {...options}/>
    <Seg label="Wiki decisions" value={value.provider} disabled={off} onChange={choose}
      items={[['local','This computer'],['openrouter_jev','OpenRouter'],['subscription','Agent', agent || fallback ? undefined : 'Choose a default agent or wiki model first.'],['off','Wiki model']] as const}/>
    {value.provider === 'local' && <><LocalModels value={value} disabled={off} choose={chooseLocal}/>{!onDisk(value) && <DecisionDownload/>}</>}
    {value.provider === 'openrouter_jev' && <CloudModels value={value} disabled={off} choose={cloud_model => save({provider: 'openrouter_jev', cloud_model})}/>}
    {value.provider === 'subscription' && <Dropdown label="Decision model" groups={groups} disabled={off}
      value={choiceKey(agent?.engine, agent?.model, agent?.effort)} placeholder={[agent?.model, agent?.effort].filter(Boolean).join(' · ')}
      onChange={key => { const pick = choices.get(key); if (pick) {save({provider: 'subscription', agent: pick});} }}/>}
    {value.provider === 'off' && <span className="set-v t-meta">The model that writes the wiki answers itself. Slower, and uses its limits.</span>}
    {ready && <span role="status">{checking ? <><AnimalLoader size="inline"/> Checking…</> : result && <State tone={result.decided ? 'ok' : undefined}>
      {result.decided ? 'Works · ' + (result.elapsed_ms / 1000).toLocaleString('en', {maximumFractionDigits: 1}) + ' s' : result.reason ?? 'No answer'}</State>}</span>}
    {ready && <button type="button" className="btn ghost sm" disabled={off} onClick={() => run(check)}>Check</button>}
    {dialog && <Dialog title={dialog === 'local' ? 'Decide on this computer?' : 'Use OpenRouter for wiki decisions?'} onClose={() => !busy && setDialog(undefined)}>
      {dialog === 'local' ? <>
        <p>Download a decision model to use it offline. Until it is ready, the model that writes the wiki makes the decisions.</p>
        <div className="set-list"><Row label="Decision model"><LocalModels value={value} disabled={off}
          choose={model => run(async () => { await send('PUT', '/kb/decisions/local/model', {model}); invalidate('decisions'); })}/></Row>
          <Row label="Model file"><DecisionDownload/></Row></div>
      </> : <>
        <p>SKAZ sends short questions and excerpts from wiki materials to OpenRouter for decisions.</p>
        <div className="set-list"><Row wide label="OpenRouter key"><Secret provider="openrouter"/></Row></div>
      </>}
      <div className="dialog__foot"><button type="button" className="btn ghost" disabled={busy} onClick={() => setDialog(undefined)}>Cancel</button>
        <button type="button" className="btn fill" disabled={busy || (dialog === 'openrouter_jev' && !value.openrouter_key)}
          onClick={() => save(dialog === 'local' ? {provider: dialog} : {provider: dialog, cloud_consent: true})}>{dialog === 'local' ? 'Use this computer' : 'Allow'}</button>
      </div>
    </Dialog>}
  </>;
}

/** Settings → Connections: the files of the chosen local model. */
export function LocalDecisionFiles() {
  const options = useDecisions();
  const [confirm, setConfirm] = useState(false);
  const { busy, run } = useJob();
  const value = options.data;
  const kept = value?.local_models.filter(model => model.downloaded) ?? [];
  return <><DecisionDownload named/>
    {!!kept.length && <button type="button" className="btn ghost sm" disabled={busy} onClick={() => setConfirm(true)}>Remove</button>}
    {confirm && value && <Dialog title={kept.length > 1 ? 'Remove decision models?' : 'Remove the decision model?'} onClose={() => !busy && setConfirm(false)}>
      <p>{value.provider === 'local' ? 'Without the chosen model, the model that writes the wiki makes the decisions. ' : ''}Using it again needs another download.</p>
      <div className="set-list">{kept.map(model => <Row key={model.id} label={model.title} hint={gigabytes(model.size_bytes)}>
        <button type="button" className="btn danger sm" disabled={busy} aria-label={'Remove ' + model.title} onClick={() => run(async () => {
          await send('DELETE', '/kb/decisions/local', undefined, {model: model.id});
          invalidate('decisions');
          if (kept.length === 1) {setConfirm(false);}
        })}><Icon name="trash-2"/>Remove</button></Row>)}</div>
      <div className="dialog__foot"><button type="button" className="btn ghost" disabled={busy} onClick={() => setConfirm(false)}>Close</button></div>
    </Dialog>}
  </>;
}
