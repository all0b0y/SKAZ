import { useMemo, useState } from 'react';
import { Dialog, get, go, invalidate, send, useData } from '../core';
import type { KbDecisions, KbRecognitionSettings, KbStudyAgent } from '../types';
import { useRedrawSettings } from '../wiki/redraw';
import { RedrawPicker } from './RedrawPicker';
import { BUDGET } from './paperObjects';
import { Dropdown, Failure, Row, Seg, Sheet, useJob } from './controls';
import type { Choice, Group } from './controls';
import { DecisionDownload, saveWiki, Secret, useCards, useDecisions, useWiki } from './options';
import { engineNames, names, unsupported, useModels } from './providers';
import type { Provider } from './providers';

function Decisions() {
  const options = useDecisions();
  const [dialog, setDialog] = useState<'local'|'openrouter_jev'>();
  const { busy, run } = useJob();
  const value = options.data;
  function choose(provider: KbDecisions['provider']) {
    run(async () => {
      await send('PUT','/kb/decisions/provider',{provider, cloud_consent: provider === 'openrouter_jev'});
      setDialog(undefined);
      invalidate('decisions');
      invalidate('settings:privacy');
    });
  }
  return <><Failure {...options}/>
    <Seg label="Wiki decisions" items={[[ 'local','This computer'],['openrouter_jev','OpenRouter'],['off','Agent']] as const}
      value={value?.provider} disabled={!value || busy || options.loading} onChange={next => {
        if (next === 'openrouter_jev' || (next === 'local' && !['running','ready'].includes(value?.local.state || ''))) {setDialog(next);}
        else {choose(next);}
      }}/>
    {dialog && <Dialog title={dialog === 'local' ? 'Decide on this computer?' : 'Use OpenRouter for wiki decisions?'} onClose={() => !busy && setDialog(undefined)}>
      {dialog === 'local' ? <>
        <p>Download the decision model to use it offline. Until it is ready, the writing agent makes decisions.</p>
        <div className="set-list"><Row label="Decision model"><DecisionDownload/></Row></div>
      </> : <>
        <p>SKAZ sends short questions and excerpts from wiki materials to OpenRouter for decisions.</p>
        <div className="set-list"><Row wide label="OpenRouter key"><Secret provider="openrouter"/></Row></div>
      </>}
      <div className="dialog__foot"><button type="button" className="btn ghost" onClick={() => setDialog(undefined)}>Cancel</button>
        <button type="button" className="btn fill" disabled={busy || (dialog === 'openrouter_jev' && !value?.openrouter_key)}
          onClick={() => choose(dialog)}>{dialog === 'local' ? 'Use this computer' : 'Allow'}</button>
      </div>
    </Dialog>}
  </>;
}

const selectedEffort = (engine?: string|null, effort?: string|null) =>
  engine === 'opencode' && effort === 'default' ? null : effort || null;
const choiceKey = (engine?: string|null, model?: string|null, effort?: string|null) =>
  JSON.stringify([engine || null, model || null, selectedEffort(engine, effort)]);

type ModelPick = {engine: KbStudyAgent['engine']; model: string | null; effort: string | null};
const SAME_AS_CHATS = 'chats';

function modelChoices(providers: Array<Provider>) {
  const choices = new Map<string,ModelPick>();
  const groups: Array<Group> = [];
  for (const engine of engineNames) {
    const options: Array<Choice> = [];
    const key = choiceKey(engine);
    choices.set(key, {engine, model:null, effort:null});
    options.push([key, names[engine] + ' · Default']);
    for (const provider of providers) {
      for (const model of provider.models) {
        if (!model.visible || model.engine !== engine) {continue;}
        for (const effort of model.reasoning.length ? model.reasoning : [null]) {
          const id = choiceKey(engine, model.id, effort);
          choices.set(id, {engine, model:model.id, effort:selectedEffort(engine,effort)});
          options.push([id, (model.displayName || model.id) + (effort ? ' · ' + effort : ''), provider.name]);
        }
      }
    }
    groups.push([names[engine], options]);
  }
  return {groups, choices};
}

export default function Defaults() {
  const models = useModels();
  const prefs = models.prefs.data;
  const wiki = useWiki();
  const recognition = useData('settings:recognition', () => get<KbRecognitionSettings>('/kb/settings/recognition'));
  const { busy, run } = useJob();
  const study = useCards();
  const {groups, choices} = useMemo(() => modelChoices(models.providers),[models.providers]);
  const redraw = useRedrawSettings();
  const defaultAgent = prefs?.default;
  const last = defaultAgent && prefs?.last_choices[defaultAgent];
  const current = models.providers.flatMap(p => p.models).find(m => m.engine === defaultAgent &&
    (last?.model ? last.model === m.id : m.isDefault));
  const chat = [current?.displayName || last?.model || (defaultAgent && names[defaultAgent]),last?.effort || current?.defaultReasoning].filter(Boolean).join(' · ');
  const studyGroups: Array<Group> = [['', [[SAME_AS_CHATS, 'Same as chats', chat || undefined]]], ...groups];
  const own = study.data?.agent;
  const setting = wiki.data;
  const providerCount = models.providers.filter(p => !p.local && !p.custom);
  const values = BUDGET.map(value => value * 1000);
  const budget = setting?.wiki_budget_characters;
  return <>
    {[...models.failures,wiki,recognition,study,redraw].map((load,i) => <Failure key={i} {...load}/>)}
    <Sheet tab="models" controls={{
      'default-agent': <Seg label="Default agent" value={defaultAgent} disabled={!prefs || busy || models.prefs.loading}
        items={[[ 'codex','Codex'],['claude_code','Claude Code',unsupported],['hermes','Hermes'],['opencode','OpenCode']]}
        onChange={engine => run(async () => {
          await send('PUT','/kb/agents/prefs/default',{engine});
          invalidate('agents:prefs'); invalidate('settings:privacy');
        })}/>,
      'chat-model': <span className="set-v">{chat || '—'}</span>,
      'picker-models': <><span className="set-v t-meta">{providerCount.filter(p => !p.hidden).length} of {providerCount.length} providers shown</span>
        <button type="button" className="btn line sm" onClick={() => go('settings',{tab:'ai', row:'pv-hide'})}>Open</button></>,
      'wiki-model': <Dropdown label="Wiki model" groups={groups} value={choiceKey(setting?.wiki_engine || defaultAgent,setting?.wiki_model,setting?.wiki_effort)}
        placeholder={[setting?.wiki_model, setting?.wiki_effort].filter(Boolean).join(' · ')} disabled={busy || !setting}
        onChange={key => {
          const pick = choices.get(key);
          if (pick) {run(() => saveWiki({wiki_engine:pick.engine, wiki_model:pick.model, wiki_effort:pick.effort}));}
        }}/>,
      'wiki-budget': <>{budget !== undefined && budget !== null && !values.includes(budget) && <span className="set-v t-meta">{budget.toLocaleString('en')}</span>}
        <div className="set-steps" role="radiogroup" aria-label="Budget">{values.map(v =>
          <button type="button" role="radio" key={v} disabled={!setting || busy} aria-checked={budget === v}
            onClick={() => run(() => saveWiki({wiki_budget_characters:v}))}><i/><span>{v/1000}k</span></button>)}</div></>,
      decisions: <Decisions/>,
      'redraw-model': <RedrawPicker providers={models.providers} settings={redraw.data}/>,
      'study-model': <Dropdown label="Study model" groups={studyGroups} value={study.data && (own ? choiceKey(own.engine, own.model, own.effort) : SAME_AS_CHATS)}
        placeholder={[own?.model, own?.effort].filter(Boolean).join(' · ')} disabled={busy || !study.data}
        onChange={key => {
          const agent = key === SAME_AS_CHATS ? null : choices.get(key);
          if (agent === undefined) {return;}
          run(async () => { await send('PATCH', '/kb/study/settings', {agent}); invalidate('study:settings'); });
        }}/>,
      'recognition-check': <Seg label="Recognition check" items={[[ 'same_as_wiki', 'Agent'],['off','Off']]}
        value={recognition.data?.engine === 'off' ? 'off':'same_as_wiki'} disabled={!recognition.data || busy}
        onChange={engine => run(async () => { await send('PUT','/kb/settings/recognition',{engine}); recognition.reload(); })}/>,
    }}/>
  </>;
}
