import { useMemo } from 'react';
import { get, go, invalidate, send, useData } from '../core';
import type { KbRecognitionSettings } from '../types';
import { useRedrawSettings } from '../wiki/redraw';
import { RedrawPicker } from './RedrawPicker';
import { BUDGET } from './paperObjects';
import { Dropdown, Failure, Seg, Sheet, useJob } from './controls';
import { refreshMemory, useMemory } from './Memory';
import type { Group } from './controls';
import { Decisions } from './Decisions';
import { choiceKey, modelChoices } from './modelChoices';
import { saveWiki, useCards, useWiki } from './options';
import { names, unsupported, useModels } from './providers';

const SAME_AS_CHATS = 'chats';

export default function Defaults() {
  const models = useModels();
  const prefs = models.prefs.data;
  const wiki = useWiki();
  const recognition = useData('settings:recognition', () => get<KbRecognitionSettings>('/kb/settings/recognition'));
  const { busy, run } = useJob();
  const study = useCards();
  const memory = useMemory();
  const {groups, choices} = useMemo(() => modelChoices(models.providers),[models.providers]);
  const redraw = useRedrawSettings();
  const defaultAgent = prefs?.requires_agent_choice ? undefined : prefs?.default;
  const last = defaultAgent && prefs?.last_choices[defaultAgent];
  const current = models.providers.flatMap(p => p.models).find(m => m.engine === defaultAgent &&
    (last?.model ? last.model === m.id : m.isDefault));
  const chat = [current?.displayName || last?.model || (defaultAgent && names[defaultAgent]),last?.effort || current?.defaultReasoning].filter(Boolean).join(' · ');
  const studyGroups: Array<Group> = [['', [[SAME_AS_CHATS, 'Same as chats', chat || undefined]]], ...groups];
  const own = study.data?.agent, reader = memory.data?.agent;
  const setting = wiki.data;
  const wikiAgent = setting && (setting.wiki_engine || defaultAgent);
  const providerCount = models.providers.filter(p => !p.local && !p.custom);
  const values = BUDGET.map(value => value * 1000);
  const budget = setting?.wiki_budget_characters;
  return <>
    {[...models.failures,wiki,recognition,study,memory,redraw].map((load,i) => <Failure key={i} {...load}/>)}
    {prefs?.requires_agent_choice && <p role="alert" className="p54-note">
      Choose a default agent. Your previous agent is unavailable. New chats and tasks that use the default will wait for your choice.
    </p>}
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
      decisions: <Decisions groups={groups} choices={choices}
        fallback={wikiAgent ? {engine:wikiAgent, model:setting?.wiki_model ?? null, effort:setting?.wiki_effort ?? null} : undefined}/>,
      'redraw-model': <RedrawPicker providers={models.providers} settings={redraw.data}/>,
      'study-model': <Dropdown label="Study model" groups={studyGroups} value={study.data && (own ? choiceKey(own.engine, own.model, own.effort) : SAME_AS_CHATS)}
        placeholder={[own?.model, own?.effort].filter(Boolean).join(' · ')} disabled={busy || !study.data}
        onChange={key => {
          const agent = key === SAME_AS_CHATS ? null : choices.get(key);
          if (agent === undefined) {return;}
          run(async () => { await send('PATCH', '/kb/study/settings', {agent}); invalidate('study:settings'); invalidate('settings:privacy'); });
        }}/>,
      'memory-model': <Dropdown label="Memory model" groups={studyGroups} value={memory.data && (reader ? choiceKey(reader.engine, reader.model, reader.effort) : SAME_AS_CHATS)}
        placeholder={[reader?.model, reader?.effort].filter(Boolean).join(' · ')} disabled={busy || !memory.data}
        onChange={key => {
          const agent = key === SAME_AS_CHATS ? null : choices.get(key);
          if (agent === undefined) {return;}
          run(async () => { await send('PATCH', '/kb/memory', {agent}); refreshMemory(); invalidate('settings:privacy'); });
        }}/>,
      'recognition-check': <Seg label="Recognition check" items={[[ 'same_as_wiki', 'Agent'],['off','Off']]}
        value={recognition.data?.engine === 'off' ? 'off':'same_as_wiki'} disabled={!recognition.data || busy}
        onChange={engine => run(async () => { await send('PUT','/kb/settings/recognition',{engine}); recognition.reload(); })}/>,
    }}/>
  </>;
}
