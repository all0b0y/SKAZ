import { setTimeout as delay } from 'node:timers/promises';
import { createAgentLogins } from './agentLogins';
import { prepareAccountTools } from '../bbAccountEnv';
import { bbProviderToolsPath } from '../bbRuntime';
import { createSignIns } from './deviceSignIn';
import { signInProcess } from './signInProcess';
import { BB_PROVIDER_IDS, isBbProviderRequest } from '../../frontend/src/api/bbProviders';
import type { BbProviderHealth, BbProviderId, BbProviderInstallState, BbProviderResult,
  BbProviderStatus } from '../../frontend/src/api/bbProviders';
import { installPrivateHermes } from './hermesInstaller';
import { CODEX_VERSION, installPrivateCodex, installPrivateOpenCode, OPEN_CODE_VERSION, supportsPrivateProviderInstall } from './providerNpmInstallers';

const MODELS_TTL_MS = 10 * 60_000;

const privateInstallers: Record<BbProviderId, (directory: string, signal: AbortSignal) => Promise<void>> = {
  codex: installPrivateCodex,
  'acp-opencode': installPrivateOpenCode,
  'acp-hermes-agent': installPrivateHermes,
};

type Health = Exclude<BbProviderHealth, 'detected' | 'not_detected' | 'needs_restart'>;

interface ProviderState {
  providerId: string;
  status: Health;
  installedVersion: string | null;
  canInstall: boolean;
  localLoginCommand?: string | null;
  loginCommand: string | null;
}

interface ProviderCatalogEntry { id: string; enabled: boolean; available: boolean; pluginEnabled: boolean }
interface ProviderModel { model: string; displayName: string; routeProviderId?: string;
  supportedReasoningEfforts: ReadonlyArray<{ reasoningEffort: string }>; defaultReasoningEffort: string; isDefault: boolean }
export interface BbProviderSdk {
  system: { providerStates(args: { hostId: string; providerId?: string }): Promise<{ providers: Array<ProviderState> }> };
  providers: {
    catalog(): Promise<Array<ProviderCatalogEntry>>;
    setEnabled(args: { providerId: string; enabled: boolean }): Promise<Array<ProviderCatalogEntry>>;
    models(args: { hostId: string; projectId?: string; providerId: string; selectedModel?: string }): Promise<{
      models: Array<ProviderModel>; selectedOnlyModels: Array<ProviderModel>; modelLoadError: object | null;
    }>;
  };
  terminals: unknown;
}

export interface BbProviderContext {
  client: BbProviderSdk;
  hostId: string;
  projectId?: string;
}

// BB reports an installed Hermes or OpenCode as ready. `signedIn` says whether it can answer.
function describe(id: BbProviderId, entry: ProviderCatalogEntry | undefined, state: ProviderState | undefined,
  signedIn: boolean): BbProviderStatus {
  const enabled = entry?.enabled === true && entry.pluginEnabled;
  const health = !entry?.available ? 'unknown' : state?.status ?? (id === 'codex' ? 'unknown' : 'not_detected');
  return {
    id, enabled, health: health === 'ready' && id !== 'codex' && !signedIn ? 'detected' : health,
    version: state?.installedVersion ?? null,
    canInstall: enabled && supportsPrivateProviderInstall() && (health === 'not_detected'
      || (health === 'not_installed' && (id !== 'codex' || state?.canInstall === true))),
    canUpdate: false,
    canSignIn: enabled && entry?.available === true && (health === 'unauthenticated' || health === 'expired'
      || (id !== 'codex' && health === 'ready' && !signedIn)),
  };
}

async function resolveStatus(context: BbProviderContext, logins: ReturnType<typeof createAgentLogins>, providerId?: BbProviderId) {
  const ids = providerId ? [providerId] : BB_PROVIDER_IDS;
  const [entries, replies, signedIn] = await Promise.all([
    context.client.providers.catalog(),
    Promise.all(ids.map((id) => context.client.system.providerStates({ hostId: context.hostId, providerId: id }))),
    Promise.all(ids.map((id) => id === 'codex' ? undefined : logins.check(id))),
  ]);
  return ids.map((id, index) => {
    const state = replies[index]?.providers.find((row) => row.providerId === id);
    return { status: describe(id, entries.find((entry) => entry.id === id), state, signedIn[index] === true), state };
  });
}

function detectedInstallation(status: BbProviderStatus) {
  if (status.id === 'codex') {
    return status.version === CODEX_VERSION && (status.health === 'ready' || status.health === 'unauthenticated' || status.health === 'expired');
  }
  return (status.health === 'detected' || status.health === 'ready') && (status.id !== 'acp-opencode' || status.version === OPEN_CODE_VERSION);
}

export function createBbProviders(options: {
  getContext(): BbProviderContext | undefined;
  terminalCwd: string;
  profileDirectory: string;
  now?: () => number;
  onForget?: () => Promise<void> | void;
}) {
  const logins = createAgentLogins(options.profileDirectory);
  const signIns = createSignIns(task => {
    void signInProcess(task, options.profileDirectory, options.terminalCwd).catch(() => task.finish(false))
      .finally(() => { forgetModels(task.id); if (task.id !== 'codex') { logins.forget(task.id); } });
  });
  const shutdown = new AbortController();
  const opening = new Map<BbProviderId,symbol>();
  const privateInstalls = new Map<BbProviderId, Promise<void>>();
  const privateStates = new Map<BbProviderId, BbProviderInstallState['status']>();
  const models = new Map<string, { at: number; result: BbProviderResult }>();
  let modelsClient: BbProviderSdk | undefined;
  const now = options.now ?? Date.now;

  function forgetModels(id?: BbProviderId) {
    if (!id) { models.clear(); return; }
    for (const key of models.keys()) { if (key.startsWith(`${id}\n`)) { models.delete(key); } }
  }

  async function startPrivateInstall(context: BbProviderContext, id: BbProviderId): Promise<BbProviderInstallState> {
    const previous = privateStates.get(id);
    if (privateInstalls.has(id) || previous === 'restart_required') { return { status: previous ?? 'running' }; }
    const [row] = await resolveStatus(context, logins, id);
    if (privateInstalls.has(id)) { return { status: privateStates.get(id) ?? 'running' }; }
    if (!row?.status.canInstall) { throw new Error('A private provider installation is unavailable.'); }
    privateStates.set(id, 'running');
    const { signal } = shutdown;
    const job = (async () => {
      let published = false;
      try {
        await privateInstallers[id](options.profileDirectory, signal);
        published = true;
        await prepareAccountTools(options.profileDirectory, bbProviderToolsPath(options.profileDirectory), id);
        for (let attempt = 0; attempt < 3; attempt += 1) {
          const [current] = await resolveStatus(context, logins, id);
          if (current && detectedInstallation(current.status)) {
            privateStates.set(id, 'completed');
            return;
          }
          await delay(1000, undefined, { signal });
        }
        // The pinned BB release caches absent installed-only providers for five
        // minutes. A fresh runtime will check the actual binary immediately.
        privateStates.set(id, 'restart_required');
      } catch {
        privateStates.set(id, published ? 'restart_required' : 'failed');
      } finally {
        forgetModels(id);
        privateInstalls.delete(id);
      }
    })();
    privateInstalls.set(id, job);
    return { status: 'running' };
  }

  async function providerStatuses(context: BbProviderContext, id?: BbProviderId) {
    const rows = await resolveStatus(context, logins, id);
    return rows.map(({ status }) => {
      if (privateStates.get(status.id) === 'restart_required') {
        if (detectedInstallation(status)) { privateStates.set(status.id, 'completed'); }
        else if (status.health === 'not_detected' || status.health === 'not_installed') {
          return { ...status, health: 'needs_restart' as const, canInstall: false };
        }
      }
      return status;
    });
  }

  async function dispatch(payload: unknown): Promise<BbProviderResult> {
    if (!isBbProviderRequest(payload)) { return { ok: false, error: 'Invalid provider request.' }; }
    if (payload.action === 'cancelSignIn') {
      signIns.cancel(payload.providerId, payload.sessionId);
      return { ok: true, action: 'cancelSignIn' };
    }
    if (payload.action === 'forget') {
      forgetModels();
      logins.forget('acp-hermes-agent');
      logins.forget('acp-opencode');
      await options.onForget?.();
      return { ok: true, action: 'forget' };
    }
    if (payload.action === 'signInOutput') {
      return { ok: true, action: 'signInOutput', signIn: signIns.read(payload.providerId, payload.sessionId) };
    }
    const context = options.getContext();
    if (!context) { return { ok: false, error: 'The private agent service is starting. Try again.' }; }
    const { client, hostId, projectId } = context;
    const { action, providerId } = payload;
    if (modelsClient !== client) { forgetModels(); modelsClient = client; }
    try {
      switch (action) {
        case 'statuses': {
          return { ok: true, action, providers: await providerStatuses(context, providerId) };
        }
        case 'setEnabled': {
          await client.providers.setEnabled({ providerId, enabled: payload.enabled });
          forgetModels(providerId);
          return { ok: true, action, providers: await providerStatuses(context, providerId) };
        }
        case 'models': {
          const key = `${providerId}\n${payload.selectedModel ?? ''}`;
          const hit = models.get(key);
          if (hit && now() - hit.at < MODELS_TTL_MS) { return hit.result; }
          const response = await client.providers.models({ hostId, projectId, providerId, selectedModel: payload.selectedModel });
          if (response.modelLoadError) { return { ok: false, error: 'The provider could not list its models.' }; }
          const entries = new Map([...response.selectedOnlyModels, ...response.models].map((model) => [model.model, model]));
          const result: BbProviderResult = { ok: true, action, models: Array.from(entries.values(), (model) => ({
            id: model.model, displayName: model.displayName, routeProviderId: model.routeProviderId ?? null,
            reasoning: model.supportedReasoningEfforts.map(({ reasoningEffort }) => reasoningEffort),
            defaultReasoning: model.defaultReasoningEffort, isDefault: model.isDefault,
          })) };
          if (modelsClient === client) { models.set(key, { at: now(), result }); }
          return result;
        }
        case 'install': {
          if (payload.kind !== 'install') { return { ok: false, error: 'Use the provider’s official instructions to update.' }; }
          return { ok: true, action, install: await startPrivateInstall(context, providerId) };
        }
        case 'installStatus': return { ok: true, action, install: { status: privateStates.get(providerId) ?? 'idle' } };
        case 'startSignIn': case 'openSignInTerminal': {
          if (providerId === 'codex' && !payload.consent) {
            return { ok: false, error: 'Confirm how Codex uses questions and material text.' };
          }
          forgetModels(providerId);
          const ticket = Symbol();
          opening.set(providerId, ticket);
          let row: BbProviderStatus | undefined;
          try {
            [row] = await providerStatuses(context, providerId);
          } finally {
            if (opening.get(providerId) === ticket) { opening.delete(providerId); }
          }
          if (shutdown.signal.aborted) {
            return { ok: false, error: 'This sign-in is no longer active.' };
          }
          if (!row?.enabled || (!row.canSignIn && row.health !== 'ready')) {
            return { ok: false, error: 'Install and enable the agent before signing in.' };
          }
          const sessionId = signIns.start(providerId, payload.account ?? 'chatgpt', action === 'openSignInTerminal');
          return { ok: true, action, sessionId };
        }
      }
    } catch {
      return { ok: false, error: 'The native provider operation did not complete. Check its status and try again.' };
    }
  }

  return {
    dispatch,
    busy: () => signIns.busy() || privateInstalls.size > 0 || opening.size > 0,
    async close() {
      shutdown.abort();
      signIns.close();
      await Promise.allSettled(privateInstalls.values());
    },
  };
}
