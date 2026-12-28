import { useMemo } from 'react';
import { api, get, useData } from '../core';
import { PROVIDER_LABELS } from './paperObjects';
import { engines, isEngine, modelList } from '../composer/models';
import type { BbProviderEngine, BbProviderId, BbProviderModel, BbProviderRequest, BbProviderStatus, KbBbPickerPrefs } from '../types';

export type Engine = BbProviderEngine;
export const engineNames = Object.keys(engines).filter(isEngine);
export const allAgents = ['codex', 'claude_code', 'hermes', 'opencode'] as const;
export type Agent = (typeof allAgents)[number];
export const names = { codex: 'Codex', claude_code: 'Claude Code', hermes:'Hermes Agent', opencode:'OpenCode' };
export const marks = { codex:'codex', claude_code:'claude-code', hermes:'hermes', opencode:'opencode' };
export const methods = { codex:'Use a ChatGPT subscription or an OpenAI API key', claude_code:'Sign in with your Claude account',
  hermes:'Uses its own providers', opencode:'Sign in to a provider through OpenCode' };
export const unsupported = 'Claude Code is unavailable in this version of the desktop agent service.';

export async function requestProvider(request: BbProviderRequest) {
  const reply = await api.bbProvider?.(request);
  if (!reply) {throw new Error('The desktop agent service is unavailable.');}
  if (!reply.ok) {throw new Error(reply.error);}
  return reply;
}

export function useStatuses(enabled = true, passive = false) {
  return useData(enabled ? 'agents:statuses' : null, async () => {
    const reply = await requestProvider({action:'statuses'});
    if (reply.action !== 'statuses') {throw new Error('Agent status unavailable.');}
    return reply.providers;
  }, passive);
}

export function usePrefs() {
  return useData('agents:prefs', () => get<KbBbPickerPrefs>('/kb/agents/prefs'));
}

export function statusOf(statuses: Array<BbProviderStatus> | undefined, agent: Agent) {
  return agent === 'claude_code' ? undefined : statuses?.find(s => s.id === engines[agent].id);
}

export function statusLabel(status?: BbProviderStatus) {
  if (!status) {return 'Unavailable';}
  if (status.installedCli==='blocked') {return 'Installed program · Permission needed';}
  if (!status.enabled) {return 'Off';}
  return ({
    ready:'Ready', detected:'Detected', not_installed:'Not installed', not_detected:'Not detected', unauthenticated:'Not signed in',
    expired:'Sign in again', unsupported_version:'Update needed', needs_restart:'Restart SKAZ', unknown:'Unavailable',
  })[status.health];
}

export function useCatalog(engine: Engine, status?: BbProviderStatus, selectedModel?: string | null, passive = false) {
  const available = status?.enabled && ['ready','detected'].includes(status.health);
  const providerId = engines[engine].id;
  const key = 'agents:models:' + providerId;
  async function load(selection?: string) {
    const result = await requestProvider({action:'models',providerId,selectedModel:selection}).catch((error: unknown) => {
      throw new Error(names[engine] + ' could not list its models.', { cause: error });
    });
    if (result.action !== 'models') {throw new Error(names[engine] + ' model list unavailable.');}
    return result.models;
  }
  const common = useData(available ? key : null, () => load(), passive);
  const missing = selectedModel && common.data && !common.error && !common.data.some(row => row.id === selectedModel);
  const choice = useData(missing ? key + ':' + selectedModel : null, () => load(selectedModel ?? undefined), passive);
  return missing ? choice : common;
}

const providerLabels = new Map<string, {label:string;mark:string}>();
for (const [id,label,mark] of PROVIDER_LABELS) {providerLabels.set(id,{label,mark});}
for (const [id,canonical] of Object.entries({
  codex:'openai', nousresearch:'nous', 'opencode-zen':'zen', 'github-copilot':'copilot', huggingface:'hf', 'lm-studio':'lmstudio',
})) {
  const found = providerLabels.get(canonical);
  if (found) {providerLabels.set(id,found);}
}
export function icon(name: string) {
  const n = name.toLowerCase();
  const known = providerLabels.get(n);
  if (known) {return known.mark;}
  const model = modelIcon(n);
  if (n.includes('/') && model) {return model;}
  if (/openrouter/.test(n)) {return 'openrouter';}
  if (/anthropic/.test(n) && !n.includes('/')) {return 'anthropic';}
  if (/copilot/.test(n)) {return 'githubcopilot';}
  if (/opencode/.test(n)) {return 'opencode';}
  if (/ollama/.test(n)) {return 'ollama';}
  return model || n;
}

const modelIcon = (name: string) => {
    const n = name.toLowerCase();
    return /gpt|o\d-|openai/.test(n) ? 'openai' : /claude|sonnet|opus|haiku/.test(n) ? 'claude-color' : /hermes/.test(n) ? 'nousresearch' : /qwen/.test(n) ? 'qwen-color'
      : /deepseek/.test(n) ? 'deepseek-color' : /kimi|moonshot/.test(n) ? 'kimi-color' : /glm|z-ai/.test(n) ? 'zai' : /llama|meta/.test(n) ? 'metaai-color'
        : /gemini|gemma/.test(n) ? 'gemini-color' : /grok|x-ai/.test(n) ? 'grok' : /minimax/.test(n) ? 'minimax-color' : /nemotron|nvidia/.test(n) ? 'nvidia-color'
          : /mimo/.test(n) ? 'xiaomimimo' : /step/.test(n) ? 'stepfun-color' : /hunyuan/.test(n) ? 'hunyuan-color' : '';
  };

type Model = ReturnType<typeof modelList>[number] & { engine: Engine };
export type Provider = {
  id: string; name: string; local: boolean; custom: boolean; models: Array<Model>; routes: Map<Engine, string>; hidden: boolean;
};

function groupModels(data: Record<Engine, Array<BbProviderModel> | undefined>, prefs?: KbBbPickerPrefs) {
  const providers = new Map<string,Provider>();
  const catalog: Partial<Record<Engine,Array<string>>> = {};
  for (const engine of engineNames) {
    const models = data[engine];
    if (!models) {continue;}
    catalog[engine] = models.map(m => m.id);
    for (const model of modelList(engine,models,prefs)) {
      const id = model.provider;
      const key = id === 'codex' ? 'openai' : id;
      let group = providers.get(key);
      if (!group) {
        group = { id:key, name:providerLabels.get(id)?.label || (id === 'hermes' ? names.hermes : id === 'opencode' ? names.opencode : id), local:/^(ollama|lm[-_]?studio)$/i.test(id), custom:id.startsWith('custom:'),
          models:[], routes:new Map(), hidden:true };
        providers.set(key,group);
      }
      group.routes.set(engine,id);
      group.models.push({...model, engine});
      if (model.active) {group.hidden = false;}
    }
  }
  return { providers:[...providers.values()], catalog };
}

export function useModels() {
  const statuses = useStatuses();
  const prefs = usePrefs();
  const choices = prefs.data?.last_choices;
  const codex = useCatalog('codex', statusOf(statuses.data,'codex'),choices?.codex?.model);
  const hermes = useCatalog('hermes', statusOf(statuses.data,'hermes'),choices?.hermes?.model);
  const opencode = useCatalog('opencode', statusOf(statuses.data,'opencode'),choices?.opencode?.model);
  const grouped = useMemo(() => groupModels({codex:codex.data,hermes:hermes.data,opencode:opencode.data},prefs.data),
    [codex.data,hermes.data,opencode.data,prefs.data]);
  return { ...grouped, statuses, prefs, loading: [statuses,prefs,codex,hermes,opencode].some(d => d.loading),
    failures: [statuses,prefs,codex,hermes,opencode].filter(d => d.error) };
}

export function providerIdOf(engine: Engine): BbProviderId {
  return engines[engine].id;
}
