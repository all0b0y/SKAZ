import { useState } from 'react';
import { get, invalidate, publishData, send } from '../core';
import type { RedrawSettings } from '../types';
import { REDRAW_KEY, REDRAW_PATH } from '../wiki/redraw';
import { Dropdown, useJob } from './controls';
import type { Choice } from './controls';
import { engineNames, names } from './providers';
import type { Engine, Provider } from './providers';

type ChoiceMap = Record<string, Array<string>>;
type Route = NonNullable<RedrawSettings['choice']>;

function routeKey({engine, model, effort}: Route) {
  return JSON.stringify([engine, model, effort ?? null]);
}

export function RedrawPicker({ providers, settings }: {
  providers: Array<Provider>; settings?: RedrawSettings;
}) {
  const { busy, run } = useJob();
  const [agent, setAgent] = useState<Engine>();
  const [catalog, setCatalog] = useState<ChoiceMap>();
  const [checking, setChecking] = useState<string>();
  const [error, setError] = useState<string>();
  const selected = settings?.choice;
  const visible = providers.flatMap(p => p.models.filter(m => m.visible).map(m => ({...m, source:p.name})));
  const agents = engineNames.filter(id => visible.some(m => m.engine === id));
  const choices = new Map<string,Route>();
  const options: Array<Choice> = [];
  // BB supplies the user's visible routes. Only the manually selected background adapter
  // can confirm the exact model ID, effort and end-to-end image transport for a redraw.
  for (const row of visible) {
    if (!agent || row.engine !== agent || !catalog || !Object.hasOwn(catalog,row.id)) {continue;}
    const efforts = catalog[row.id];
    if (!efforts) {continue;}
    for (const variant of row.reasoning.length ? row.reasoning : [null]) {
      const effort = agent === 'opencode' && variant === 'default' ? null : variant;
      if (effort && !efforts.includes(effort)) {continue;}
      const route = {engine:agent, model:row.id, effort};
      const key = routeKey(route);
      if (choices.has(key)) {continue;}
      choices.set(key, route);
      options.push([key, (row.displayName || row.id) + (variant ? ' · ' + variant : ''), row.source]);
    }
  }
  function check(action: () => Promise<void>) {
    run(async () => {
      setError(undefined);
      try {await action();}
      catch (error_) {setError(error_ instanceof Error ? error_.message : 'Could not confirm image support.');}
      finally {setChecking(undefined);}
    });
  }
  function loadAgent(key: string) {
    const id = agents.find(name => name === key);
    if (!id) {return;}
    setAgent(id);
    setCatalog(undefined);
    check(async () => setCatalog(await get<ChoiceMap>(REDRAW_PATH + '/models/' + id)));
  }
  const saved = selected && (!agent || agent === selected.engine) ? selected : undefined;
  const savedName = visible.find(m => m.id === saved?.model && m.engine === saved.engine)?.displayName;
  const status = busy ? 'Checking image support…' : error || (catalog && !options.length
    ? 'No visible models on this agent accept image input.'
    : !agent && saved ? settings?.reason : undefined);
  return <>
    {status && <span className="t-meta" role={error ? 'alert' : 'status'}>{status}</span>}
    <Dropdown label="Redraw agent" items={agents.map(id => [id,names[id]])}
      disabled={busy || !settings || !agents.length} value={agent ?? selected?.engine}
      placeholder={selected ? names[selected.engine] : 'Choose agent'} onChange={loadAgent}/>
    {!agent && saved && <button type="button" className="btn line sm" aria-label="Change redraw model"
      disabled={busy || !agents.includes(saved.engine)} onClick={() => loadAgent(saved.engine)}>
      {[savedName || saved.model, saved.effort].filter(Boolean).join(' · ')}
    </button>}
    {agent && <Dropdown label="Redraw model" items={options}
      disabled={busy || !options.length} value={checking ?? (saved ? routeKey(saved) : undefined)}
      placeholder={saved ? [savedName || saved.model, saved.effort].filter(Boolean).join(' · ') : 'Choose model'}
      onChange={key => {
        const choice = choices.get(key);
        if (!choice) {return;}
        setChecking(key);
        check(async () => {
          publishData(REDRAW_KEY, await send<RedrawSettings>('PUT', REDRAW_PATH, choice));
          invalidate('settings:privacy');
        });
      }}/>}
  </>;
}
