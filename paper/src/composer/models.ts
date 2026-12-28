import { routeName } from '../../../frontend/src/api/bbAccountRoutes'
export { routeName, accountProvider } from '../../../frontend/src/api/bbAccountRoutes'
import type { BbProviderEngine, BbProviderModel, KbBbPickerPrefs } from '../types'

export const engines = {
  codex: { name: 'Codex', id: 'codex' },
  hermes: { name: 'Hermes Agent', id: 'acp-hermes-agent' },
  opencode: { name: 'OpenCode', id: 'acp-opencode' },
} as const

export function isEngine(name: string | undefined): name is BbProviderEngine {
  return name !== undefined && Object.hasOwn(engines, name)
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
