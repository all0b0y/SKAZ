import { BB_PROVIDER_BY_ENGINE } from './bbProviders'
import type { BbProviderEngine, BbProviderId, BbProviderModel } from './bbProviders'

export const agentForProvider: Record<BbProviderId, BbProviderEngine> = {
  codex: 'codex', 'acp-hermes-agent': 'hermes', 'acp-opencode': 'opencode',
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
  const name = route && route !== engine && route !== BB_PROVIDER_BY_ENGINE[engine] ? route : routeName(engine,model.id)
  if (engine === 'opencode' && name === 'opencode' && model.id.startsWith('opencode/')) {return 'opencode-zen'}
  if (name.startsWith('custom:')) {return name}
  const key = name.toLowerCase()
  return providerAliases.get(key) ?? key
}

export function accountRouteForModel(providerId: BbProviderId, model?: string | null, routeProviderId: string | null = null): string | undefined {
  if (providerId === 'codex') {return 'openai'}
  if (!model) {return undefined}
  const engine = agentForProvider[providerId]
  const route = accountProvider(engine,{id:model,routeProviderId})
  if (route === engine) {return undefined}
  return engine === 'opencode' && route === 'chatgpt' ? 'openai' : route
}

export function isFreeModel(provider: string | undefined, model?: string | null) {
  return provider === 'opencode-zen' && /^opencode\/(?:free|.+-free)$/u.test(model ?? '')
}

export function isLocalProvider(provider: string | undefined) {
  return provider === 'ollama' || provider === 'lmstudio'
}

export type RouteProviderLookup = (provider: BbProviderId, model: string) => string | null | undefined

// Omission keeps the current model. An explicit reset can move a multi-provider
// chat to a different recipient. Only keep the thread if both routes are known.
export function requiresProviderReview(provider: BbProviderId, before: string | null, after?: string | null,
  lookup?: RouteProviderLookup) {
  if (provider === 'codex' || after === undefined || before === after) {return false}
  if (!before || !after) {return true}
  const current = accountRouteForModel(provider,before,lookup?.(provider,before))
  return !current || current !== accountRouteForModel(provider,after,lookup?.(provider,after))
}
