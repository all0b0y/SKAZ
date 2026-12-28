export const BB_PROVIDER_IDS = ['codex', 'acp-hermes-agent', 'acp-opencode'] as const;
export type BbProviderId = (typeof BB_PROVIDER_IDS)[number];
export type BbProviderEngine = 'codex' | 'hermes' | 'opencode';

export const BB_PROVIDER_BY_ENGINE: Readonly<Record<BbProviderEngine, BbProviderId>> = {
  codex: 'codex', hermes: 'acp-hermes-agent', opencode: 'acp-opencode',
};

export function isBbProviderId(value: unknown): value is BbProviderId {
  return BB_PROVIDER_IDS.some((id) => id === value);
}

export function isBbProviderEngine(value: unknown): value is BbProviderEngine {
  return typeof value === 'string' && Object.hasOwn(BB_PROVIDER_BY_ENGINE, value);
}

export type BbProviderHealth = 'ready' | 'detected' | 'not_installed' | 'not_detected' | 'unauthenticated'
  | 'expired' | 'unsupported_version' | 'needs_restart' | 'unknown';

export interface BbProviderStatus {
  id: BbProviderId;
  installedCli?: 'allowed' | 'blocked';
  health: BbProviderHealth;
  version: string | null;
  enabled: boolean;
  canInstall: boolean;
  canUpdate: boolean;
  canSignIn: boolean;
}

export interface BbProviderModel {
  id: string;
  displayName: string;
  routeProviderId: string | null;
  reasoning: Array<string>;
  defaultReasoning: string | null;
  isDefault: boolean;
}

export type BbSignInAccount = 'chatgpt' | 'copilot' | 'nous';

export type BbProviderSignInOutput =
  | { status: 'starting' | 'finished' | 'failed' | 'expired' | 'terminal' | 'disconnected' }
  | { status: 'running'; url: string; code: string };

export type BbProviderInstallStage = 'prepare' | 'tools' | 'download' | 'repository' | 'venv' | 'python-deps'
  | 'verify' | 'acp' | 'publish' | 'detect';

export interface BbProviderInstallState {
  status: 'idle' | 'running' | 'completed' | 'restart_required' | 'failed';
  stage?: BbProviderInstallStage;
  timeoutSeconds?: 30 | 600;
}

export type BbProviderRequest =
  | { action: 'statuses'; providerId?: BbProviderId }
  | { action: 'models'; providerId: BbProviderId; selectedModel?: string }
  | { action: 'setEnabled'; providerId: BbProviderId; enabled: boolean; installedCli?: true }
  | { action: 'install'; providerId: BbProviderId; kind: 'install' | 'update' }
  | { action: 'installStatus'; providerId: BbProviderId }
  | { action: 'startSignIn' | 'openSignInTerminal'; providerId: BbProviderId; consent: boolean; account?: BbSignInAccount }
  | { action: 'signInOutput' | 'cancelSignIn'; providerId: BbProviderId; sessionId: string }
  // Accounts changed in SKAZ: drop the remembered model lists and sign-in checks.
  | { action: 'forget' };

export type BbProviderResult =
  | { ok: false; error: string }
  | { ok: true; action: 'statuses' | 'setEnabled'; providers: Array<BbProviderStatus> }
  | { ok: true; action: 'models'; models: Array<BbProviderModel> }
  | { ok: true; action: 'install' | 'installStatus'; install: BbProviderInstallState }
  | { ok: true; action: 'signInOutput'; signIn: BbProviderSignInOutput }
  | { ok: true; action: 'startSignIn' | 'openSignInTerminal'; sessionId: string }
  | { ok: true; action: 'cancelSignIn' | 'forget' };

export const MAX_MODEL_ID = 200;
export const MAX_REASONING = 50;

export function isBbProviderRequest(value: unknown): value is BbProviderRequest {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) { return false; }
  if (!('action' in value)) { return false; }
  const providerId = 'providerId' in value ? value.providerId : undefined;
  if (value.action === 'forget') { return providerId === undefined; }
  if (value.action === 'statuses') {
    return providerId === undefined || isBbProviderId(providerId);
  }
  if (!isBbProviderId(providerId)) { return false; }
  switch (value.action) {
    case 'models':
      return !('selectedModel' in value) || value.selectedModel === undefined || (typeof value.selectedModel === 'string'
        && value.selectedModel.length > 0 && value.selectedModel.length <= MAX_MODEL_ID);
    case 'setEnabled': return 'enabled' in value && typeof value.enabled === 'boolean'
      && (!('installedCli' in value) || (value.enabled && value.installedCli === true));
    case 'install': return 'kind' in value && (value.kind === 'install' || value.kind === 'update');
    case 'installStatus': return true;
    case 'startSignIn': case 'openSignInTerminal': {
      if (!('consent' in value) || typeof value.consent !== 'boolean') {return false;}
      const account = 'account' in value ? value.account : 'chatgpt';
      return account === 'chatgpt' || (account === 'copilot' && providerId === 'acp-opencode')
        || (account === 'nous' && providerId === 'acp-hermes-agent');
    }
    case 'cancelSignIn': case 'signInOutput':
      return 'sessionId' in value && typeof value.sessionId === 'string' && /^[a-f0-9-]{36}$/u.test(value.sessionId);
    default: return false;
  }
}
