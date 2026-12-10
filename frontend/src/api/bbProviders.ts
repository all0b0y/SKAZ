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

export interface BbProviderSignInOutput {
  output: string;
  nextSeq: number;
  status: 'starting' | 'running' | 'finished' | 'disconnected';
  exitCode: number | null;
}

export interface BbProviderInstallState {
  status: 'idle' | 'running' | 'completed' | 'restart_required' | 'failed';
}

export type BbProviderRequest =
  | { action: 'statuses'; providerId?: BbProviderId }
  | { action: 'models'; providerId: BbProviderId; selectedModel?: string }
  | { action: 'setEnabled'; providerId: BbProviderId; enabled: boolean }
  | { action: 'install'; providerId: BbProviderId; kind: 'install' | 'update' }
  | { action: 'installStatus' | 'cancelSignIn'; providerId: BbProviderId }
  | { action: 'startSignIn'; providerId: BbProviderId; consent: boolean }
  | { action: 'signInOutput'; providerId: BbProviderId; sinceSeq: number }
  | { action: 'signInInput'; providerId: BbProviderId; input: string };

export type BbProviderResult =
  | { ok: false; error: string }
  | { ok: true; action: 'statuses' | 'setEnabled'; providers: Array<BbProviderStatus> }
  | { ok: true; action: 'models'; models: Array<BbProviderModel> }
  | { ok: true; action: 'install' | 'installStatus'; install: BbProviderInstallState }
  | { ok: true; action: 'signInOutput'; signIn: BbProviderSignInOutput }
  | { ok: true; action: 'startSignIn' | 'cancelSignIn' | 'signInInput' };

const MAX_INPUT = 1024;
const MAX_MODEL_ID = 512;

export function isBbProviderRequest(value: unknown): value is BbProviderRequest {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) { return false; }
  if (!('action' in value)) { return false; }
  const providerId = 'providerId' in value ? value.providerId : undefined;
  if (value.action === 'statuses') {
    return providerId === undefined || isBbProviderId(providerId);
  }
  if (!isBbProviderId(providerId)) { return false; }
  switch (value.action) {
    case 'models':
      return !('selectedModel' in value) || value.selectedModel === undefined || (typeof value.selectedModel === 'string'
        && value.selectedModel.length > 0 && value.selectedModel.length <= MAX_MODEL_ID);
    case 'setEnabled': return 'enabled' in value && typeof value.enabled === 'boolean';
    case 'install': return 'kind' in value && (value.kind === 'install' || value.kind === 'update');
    case 'installStatus': case 'cancelSignIn': return true;
    case 'startSignIn': return 'consent' in value && typeof value.consent === 'boolean';
    case 'signInOutput':
      return 'sinceSeq' in value && typeof value.sinceSeq === 'number'
        && Number.isSafeInteger(value.sinceSeq) && value.sinceSeq >= 0;
    case 'signInInput':
      return 'input' in value && typeof value.input === 'string' && value.input.length > 0 && value.input.length <= MAX_INPUT
        && !value.input.includes('\0');
    default: return false;
  }
}
