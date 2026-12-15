import type { BbProviderEngine, BbProviderModel, KbBbPickerPrefs } from '../types'

export const engines = {
  codex: { name: 'Codex', id: 'codex' },
  hermes: { name: 'Hermes Agent', id: 'acp-hermes-agent' },
  opencode: { name: 'OpenCode', id: 'acp-opencode' },
} as const

export function isEngine(name: string | undefined): name is BbProviderEngine {
  return name !== undefined && Object.hasOwn(engines, name)
}

// Matches knowledge/agents/model_prefs.py, including the saved choices of disabled providers.
export function routeName(engine: BbProviderEngine, id: string) {
  if (engine === 'hermes' && id.includes(':')) {
    const parts = id.split(':')
    return parts.slice(0, parts[0] === 'custom' && parts.length > 2 ? 2 : 1).join(':') || engine
  }
  if (engine === 'opencode' && id.includes('/')) {return id.split('/')[0] || engine}
  return engine
}

// Hermes sends "Provider · Model" and OpenCode "Provider/Model". The picker names a provider once,
// above its models, so the prefix only hides the model's own name.
export function modelName(engine: BbProviderEngine, {id, displayName}: Pick<BbProviderModel, 'id' | 'displayName'>) {
  const name = displayName || id
  if (engine === 'codex') {return name}
  const route = routeName(engine, id)
  const mark = engine === 'hermes' ? ' · ' : '/'
  const at = name.indexOf(mark)
  const bare = name === id && route !== engine ? id.slice(route.length + 1) || id
    : at > 0 && name.slice(at + mark.length).trim() || name
  // Hermes can include the same route twice, e.g. OpenRouter · openrouter/pareto-code.
  return bare.toLowerCase().startsWith(route.toLowerCase() + '/') ? bare.slice(route.length + 1) || bare : bare
}

export function modelList(engine: BbProviderEngine, models: Array<BbProviderModel>, prefs?: KbBbPickerPrefs) {
  const seen = new Map<string, number>()
  const kept = new Map<string, Set<string>>()
  return models.map(model => {
    const provider = routeName(engine, model.id)
    const key = engine + '::' + provider
    const count = seen.get(key) ?? 0
    seen.set(key, count + 1)
    if (!kept.has(key) && prefs?.provider_models[key]) {kept.set(key, new Set(prefs.provider_models[key]))}
    const selected = kept.get(key)?.has(model.id) ?? prefs?.models[engine + '::' + model.id] ?? (count < 50)
    const active = prefs?.providers[key] !== false
    return { ...model, displayName: modelName(engine, model), provider, active, selected, visible: active && selected }
  })
}

// The account registry is shared, while individual engines name their model routes
// differently. Keep routeName untouched for the existing saved preferences.
const providerAliases = new Map<string,string>([
  ['openai-codex','chatgpt'], ['github-copilot','copilot'], ['google','gemini'],
  ['google-gemini','gemini'], ['nousresearch','nous'], ['lm-studio','lmstudio'],
  ['lm_studio','lmstudio'], ['moonshotai','moonshot'], ['codex','openai'],
  ['openai-api','openai'], ['kimi-coding','moonshot'], ['vercel','ai-gateway'],
  ['nebius','nebius-token-factory'], ['fireworks-ai','fireworks'], ['novita-ai','novita'],
])

export function accountProvider(engine: BbProviderEngine, model: Pick<BbProviderModel, 'id' | 'routeProviderId'>) {
  const route = model.routeProviderId
  const name = route && route !== engine && route !== engines[engine].id ? route : routeName(engine,model.id)
  if (engine === 'opencode' && name === 'opencode' && model.id.startsWith('opencode/')) {return 'opencode-zen'}
  return providerAliases.get(name.toLowerCase()) ?? name
}
