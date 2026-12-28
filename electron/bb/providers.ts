import { setTimeout as delay } from 'node:timers/promises';
import { dirname } from 'node:path';
import { allowSystemProgram, installedCli, systemProgram } from './installedCli';
import { createAgentLogins } from './agentLogins';
import { prepareAccountTools } from '../bbAccountEnv';
import { bbProviderToolsPath } from '../bbRuntime';
import { createSignIns } from './deviceSignIn';
import { signInProcess } from './signInProcess';
import { BB_PROVIDER_IDS, isBbProviderRequest, MAX_MODEL_ID, MAX_REASONING } from '../../frontend/src/api/bbProviders';
import type { BbProviderHealth, BbProviderId, BbProviderInstallState, BbProviderModel, BbProviderResult,
  BbProviderStatus } from '../../frontend/src/api/bbProviders';
import { installPrivateHermes } from './hermesInstaller';
import { CODEX_VERSION, installPrivateCodex, installPrivateOpenCode, OPEN_CODE_VERSION, supportsPrivateProviderInstall } from './providerNpmInstallers';

const MODELS_TTL_MS = 10 * 60_000;

const privateInstallers: Record<BbProviderId, typeof installPrivateHermes> = {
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
  const [entries, replies] = await Promise.all([
    context.client.providers.catalog(),
    Promise.allSettled(ids.map(async id => context.client.system.providerStates({ hostId: context.hostId, providerId: id }))),
  ]);
  return Promise.all(ids.map(async (id, index) => {
    const reply = replies[index];
    const entry = entries.find(row => row.id === id);
    try {
      if (reply?.status !== 'fulfilled') { throw new Error('Agent unavailable'); }
      const state = reply.value.providers.find(row => row.providerId === id);
      const signedIn = id !== 'codex' && entry?.available && entry.enabled && entry.pluginEnabled
        && state?.status === 'ready' && await logins.check(id);
      return { status: describe(id, entry, state, signedIn === true), state };
    } catch {
      return { status: describe(id, entry && { ...entry, available: false }, undefined, false), state: undefined };
    }
  }));
}

function detectedInstallation(status: BbProviderStatus) {
  if (status.id === 'codex') {
    return status.version === CODEX_VERSION && (status.health === 'ready' || status.health === 'unauthenticated' || status.health === 'expired');
  }
  return (status.health === 'detected' || status.health === 'ready') && (status.id !== 'acp-opencode' || status.version === OPEN_CODE_VERSION);
}

function publicModel(model: ProviderModel): BbProviderModel {
  return {
    id: model.model, displayName: model.displayName, routeProviderId: model.routeProviderId ?? null,
    reasoning: model.supportedReasoningEfforts.map(row => row.reasoningEffort).filter(level => level.length <= MAX_REASONING),
    defaultReasoning: model.defaultReasoningEffort?.length <= MAX_REASONING ? model.defaultReasoningEffort : null,
    isDefault: model.isDefault,
  };
}

export function createBbProviders(options: {
  getContext(): BbProviderContext | undefined;
  terminalCwd: string;
  profileDirectory: string;
  now?: () => number;
  onForget?: () => Promise<void> | void;
}) {
  const logins = createAgentLogins(options.profileDirectory);
  const signingIn = new Map<Promise<void>, BbProviderId>();
  const signIns = createSignIns(task => {
    const work = signInProcess(task, options.profileDirectory, options.terminalCwd).catch(() => task.finish(false))
      .finally(() => { signingIn.delete(work); forgetModels(task.id); if (task.id !== 'codex') { logins.forget(task.id); } });
    signingIn.set(work,task.id);
  });
  const shutdown = new AbortController();
  const opening = new Map<BbProviderId,symbol>();
  const changing = new Set<BbProviderId>();
  const privateInstalls = new Map<BbProviderId, Promise<void>>();
  const privateStates = new Map<BbProviderId, BbProviderInstallState>();
  // A generation owns both in-flight requests and their results. Dropping it
  // also isolates late replies from a previous account on the very same SDK.
  type Catalog = {
    common?: { at: number; rows: Array<BbProviderModel> };
    choices: Map<string, { at: number; row?: BbProviderModel }>;
    pending: Map<string, Promise<BbProviderResult>>;
  };
  const catalogs = new Map<BbProviderId, Catalog>();
  let owner: BbProviderContext | undefined;
  const now = options.now ?? Date.now;

  function forgetModels(id?: BbProviderId) {
    if (id) { catalogs.delete(id); } else { catalogs.clear(); }
  }

  async function listModels(context: BbProviderContext, providerId: BbProviderId, selectedModel?: string): Promise<BbProviderResult> {
    const catalog: Catalog = catalogs.get(providerId) ?? { choices: new Map(), pending: new Map() };
    catalogs.set(providerId, catalog);
    const key = selectedModel ?? '';
    const pending = catalog.pending.get(key);
    if (pending) { return pending; }
    const { common, choices } = catalog;
    const choice = choices.get(key);
    if (common && now() - common.at < MODELS_TTL_MS && (common.rows.length || choice?.row)) {
      if (!selectedModel || common.rows.some(row => row.id === selectedModel)) {
        return { ok: true, action: 'models', models: common.rows };
      }
      if (choice && now() - choice.at < MODELS_TTL_MS) {
        return { ok: true, action: 'models', models: choice.row ? [choice.row, ...common.rows] : common.rows };
      }
    }
    const { client, hostId, projectId } = context;
    const load = client.providers.models({ hostId, projectId, providerId, selectedModel }).then((response): BbProviderResult => {
      const current = options.getContext();
      if (catalogs.get(providerId) !== catalog || current?.client !== client || current.hostId !== hostId
        || current.projectId !== projectId || response.modelLoadError) {
        return { ok: false, error: 'The provider could not list its models.' };
      }
      const entries = new Map(response.models.filter(m => m.model && m.model.length <= MAX_MODEL_ID).map(m => [m.model, publicModel(m)]));
      const rows = [...entries.values()];
      const special = response.selectedOnlyModels.find(m => m.model === selectedModel);
      const row = special && (entries.get(key) ?? publicModel(special));
      const models = row ? [row, ...rows.filter(m => m.id !== key)] : rows;
      const at = now();
      if (models.length) {
        catalog.common = { at, rows };
        if (selectedModel) {
          choices.set(key, { at, row });
          if (choices.size > 64) { choices.delete(choices.keys().next().value ?? ''); }
        }
      }
      return { ok: true, action: 'models', models };
    }).finally(() => catalog.pending.delete(key));
    catalog.pending.set(key, load);
    return load;
  }

  async function startPrivateInstall(context: BbProviderContext, id: BbProviderId): Promise<BbProviderInstallState> {
    const previous = privateStates.get(id);
    if (previous?.status === 'running' || previous?.status === 'restart_required') { return previous; }
    const [row] = await resolveStatus(context, logins, id);
    const latest = privateStates.get(id);
    if (latest && latest !== previous) { return latest; }
    if (!row?.status.canInstall && !(installedCli(options.profileDirectory,id)==='blocked' && supportsPrivateProviderInstall())) {
      throw new Error('A private provider installation is unavailable.');
    }
    const hermes = id === 'acp-hermes-agent';
    privateStates.set(id, hermes ? {status:'running',stage:'prepare'} : {status:'running'});
    const { signal } = shutdown;
    const job = (async () => {
      let published = false;
      try {
        await privateInstallers[id](options.profileDirectory, signal, stage => {
          privateStates.set(id, {status:'running',stage});
        });
        published = true;
        if (hermes) {privateStates.set(id, {status:'running',stage:'detect'});}
        await prepareAccountTools(options.profileDirectory, bbProviderToolsPath(options.profileDirectory), id);
        for (let attempt = 0; attempt < 3; attempt += 1) {
          const [current] = await resolveStatus(context, logins, id);
          if (current && detectedInstallation(current.status)) {
            privateStates.set(id, {status:'completed'});
            return;
          }
          await delay(1000, undefined, { signal });
        }
        // The pinned BB release caches absent installed-only providers for five
        // minutes. A fresh runtime will check the actual binary immediately.
        privateStates.set(id, {status:'restart_required'});
      } catch (error) {
        // Do not expose a command, path or diagnostic text to the renderer.
        const timeout = hermes && error && typeof error === 'object' && 'timeoutSeconds' in error
          && (error.timeoutSeconds === 30 || error.timeoutSeconds === 600) ? error.timeoutSeconds : undefined;
        privateStates.set(id, published ? {status:'restart_required'} : {
          ...privateStates.get(id), status:'failed', ...(timeout && {timeoutSeconds:timeout}),
        });
      } finally {
        forgetModels(id);
        privateInstalls.delete(id);
      }
    })();
    privateInstalls.set(id, job);
    return privateStates.get(id) ?? {status:'running'};
  }

  async function providerStatuses(context: BbProviderContext, id?: BbProviderId) {
    const rows = await resolveStatus(context, logins, id);
    return rows.map(({ status }) => {
      const permission = installedCli(options.profileDirectory,status.id);
      if (permission === 'blocked') {
        return { ...status, installedCli:permission, health:'detected' as const, enabled:false, version:null,
          canInstall:supportsPrivateProviderInstall(), canSignIn:false };
      }
      if (privateStates.get(status.id)?.status === 'restart_required') {
        if (detectedInstallation(status)) { privateStates.set(status.id, {status:'completed'}); }
        else if (status.health === 'not_detected' || status.health === 'not_installed') {
          return { ...status, health: 'needs_restart' as const, canInstall: false };
        }
      }
      return permission ? {...status, installedCli:permission} : status;
    });
  }

  function busy(id?:BbProviderId) {
    return id ? changing.has(id) || privateInstalls.has(id) || opening.has(id) || signIns.busy(id) || [...signingIn.values()].includes(id)
      : changing.size>0 || privateInstalls.size>0 || opening.size>0 || signIns.busy() || signingIn.size>0;
  }

  async function setEnabled(context: BbProviderContext, providerId: BbProviderId, enabled: boolean, consent: boolean) {
    if (busy(providerId)) {
      throw new Error('An agent change is pending.');
    }
    const profile = options.profileDirectory;
    const file = systemProgram(profile, providerId);
    const previous = installedCli(profile,providerId);
    if ((enabled && previous === 'blocked' && !consent) || (consent && !file)) {
      throw new Error('Confirm the installed program first.');
    }
    changing.add(providerId);
    try {
      if (file && enabled !== (previous === 'allowed')) {
        await allowSystemProgram(profile,providerId,enabled);
        await prepareAccountTools(profile,dirname(file),providerId);
        if (systemProgram(profile,providerId) !== file) {throw new Error('The installed program changed.');}
      }
      await context.client.providers.setEnabled({providerId,enabled});
    } catch (error) {
      if (file && enabled && previous === 'blocked') {
        await allowSystemProgram(profile,providerId,false);
        await prepareAccountTools(profile,dirname(file),providerId);
      }
      throw error;
    } finally {
      changing.delete(providerId);
      forgetModels(providerId);
      if (providerId !== 'codex') {logins.forget(providerId);}
    }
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
    if (payload.action === 'installStatus') {
      return { ok:true, action:'installStatus', install: privateStates.get(payload.providerId) ?? {status:'idle'} };
    }
    const context = options.getContext();
    if (!context) { return { ok: false, error: 'The private agent service is starting. Try again.' }; }
    const { client } = context;
    const { action, providerId } = payload;
    if (owner?.client !== client || owner.hostId !== context.hostId || owner.projectId !== context.projectId) {
      forgetModels();
      owner = { ...context };
    }
    try {
      if ('providerId' in payload && providerId && (action==='models' || action==='startSignIn' || action==='openSignInTerminal')
          && (changing.has(providerId) || installedCli(options.profileDirectory,providerId)==='blocked')) {
        return {ok:false,error:'Enable this installed program for the current SKAZ profile first.'};
      }
      switch (action) {
        case 'statuses': {
          return { ok: true, action, providers: await providerStatuses(context, providerId) };
        }
        case 'setEnabled': {
          await setEnabled(context,providerId,payload.enabled,payload.installedCli === true);
          return { ok: true, action, providers: await providerStatuses(context, providerId) };
        }
        case 'models': return await listModels(context, providerId, payload.selectedModel);
        case 'install': {
          if (payload.kind !== 'install') { return { ok: false, error: 'Use the provider’s official instructions to update.' }; }
          return { ok: true, action, install: await startPrivateInstall(context, providerId) };
        }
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
            if (opening.get(providerId) !== ticket) {
              return {ok:false,error:'This sign-in was replaced by a newer attempt.'};
            }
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
    route(providerId:BbProviderId,model?:string|null) {
      if (!model || owner?.client !== options.getContext()?.client) { return undefined; }
      const catalog = catalogs.get(providerId);
      return (catalog?.common?.rows.find(row=>row.id===model) ?? catalog?.choices.get(model)?.row)?.routeProviderId;
    },
    busy,
    async close() {
      shutdown.abort();
      signIns.close();
      forgetModels();
      await Promise.allSettled([...privateInstalls.values(), ...signingIn.keys()]);
    },
  };
}
