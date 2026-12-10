import { mkdir } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { stripVTControlCharacters } from 'node:util';
import { BB_PROVIDER_IDS, isBbProviderRequest } from '../../frontend/src/api/bbProviders';
import type { BbProviderHealth, BbProviderId, BbProviderInstallState, BbProviderResult,
  BbProviderSignInOutput, BbProviderStatus } from '../../frontend/src/api/bbProviders';
import { installPrivateHermes } from './hermesInstaller';
import { installPrivateOpenCode, OPEN_CODE_VERSION, supportsPrivateProviderInstall } from './opencodeInstaller';

type PrivateProvider = Exclude<BbProviderId, 'codex'>;
const privateInstallers: Record<PrivateProvider, (directory: string, signal: AbortSignal) => Promise<void>> = {
  'acp-opencode': installPrivateOpenCode,
  'acp-hermes-agent': installPrivateHermes,
};

type TerminalState = 'starting' | 'running' | 'exited' | 'disconnected';
type Health = Exclude<BbProviderHealth, 'detected' | 'not_detected' | 'needs_restart'>;

interface ProviderState {
  providerId: string;
  status: Health;
  installedVersion: string | null;
  canInstall: boolean;
  canUpdate: boolean;
  localLoginCommand?: string | null;
  loginCommand: string | null;
}

interface ProviderCatalogEntry { id: string; enabled: boolean; available: boolean; pluginEnabled: boolean }
interface ProviderModel { model: string; displayName: string; routeProviderId?: string;
  supportedReasoningEfforts: ReadonlyArray<{ reasoningEffort: string }>; defaultReasoningEffort: string; isDefault: boolean }
interface InstallJob { id: string; provider: string; state: 'running' | 'completed' | 'failed' }
interface TerminalOutput { nextSeq: number; chunks: ReadonlyArray<{ dataBase64: string }>;
  status: TerminalState; exitCode: number | null }

export interface BbProviderSdk {
  system: { providerStates(args: { hostId: string; providerId?: string }): Promise<{ providers: Array<ProviderState> }> };
  providers: {
    catalog(): Promise<Array<ProviderCatalogEntry>>;
    setEnabled(args: { providerId: string; enabled: boolean }): Promise<Array<ProviderCatalogEntry>>;
    models(args: { hostId: string; projectId?: string; providerId: string; selectedModel?: string }): Promise<{
      models: Array<ProviderModel>; selectedOnlyModels: Array<ProviderModel>; modelLoadError: object | null;
    }>;
  };
  hosts: {
    experimental_startProviderCliInstall(args: { hostId: string; provider: string; actionKind: 'install' | 'update' }): Promise<InstallJob>;
    experimental_providerCliInstallJobs: { list(args: { hostId: string }): Promise<Array<InstallJob>> };
  };
  terminals: {
    create(args: { scope: { kind: 'host_path'; hostId: string; cwd: string };
      title: string; rows: number; cols: number; start: { mode: 'argv'; argv: Array<string> } }): Promise<{ id: string }>;
    output(args: { terminalId: string; sinceSeq: number; limitChunks: number; tailBytes: number }): Promise<TerminalOutput>;
    input(args: { terminalId: string; dataBase64: string }): Promise<{ id: string }>;
    close(args: { terminalId: string; mode: 'force' }): Promise<{ id: string }>;
  };
}

export interface BbProviderContext {
  client: BbProviderSdk;
  hostId: string;
  projectId?: string;
}

const NAME: Record<BbProviderId, string> = { codex: 'Codex', 'acp-hermes-agent': 'Hermes Agent', 'acp-opencode': 'OpenCode' };
const NATIVE_LOGIN = { 'acp-hermes-agent': ['hermes', 'model'], 'acp-opencode': ['opencode', 'auth', 'login'] };

function loginArgv(id: BbProviderId, state: ProviderState | undefined): Array<string> | undefined {
  if (!state) { return undefined; }
  if (id === 'codex') {
    if (state.status !== 'unauthenticated' && state.status !== 'expired') { return undefined; }
    for (const command of [state.localLoginCommand, state.loginCommand]) {
      if (command === 'codex login' || command === 'codex login --device-auth') { return command.split(' '); }
    }
    return undefined;
  }
  if (state.status === 'ready' || state.status === 'unauthenticated' || state.status === 'expired') {
    return NATIVE_LOGIN[id];
  }
  return undefined;
}

function describe(id: BbProviderId, entry: ProviderCatalogEntry | undefined, state: ProviderState | undefined): BbProviderStatus {
  const enabled = entry?.enabled === true && entry.pluginEnabled;
  const health = !entry?.available ? 'unknown' : state?.status ?? (id === 'codex' ? 'unknown' : 'not_detected');
  return {
    id, enabled, health: health === 'ready' && id !== 'codex' ? 'detected' : health,
    version: state?.installedVersion ?? null,
    canInstall: enabled && (
      (health === 'not_installed' && state?.canInstall === true)
      || (id !== 'codex' && supportsPrivateProviderInstall() && (health === 'not_detected' || health === 'not_installed'))
    ),
    canUpdate: enabled && state?.canUpdate === true,
    canSignIn: enabled && entry?.available === true && loginArgv(id, state) !== undefined,
  };
}

async function resolveStatus(context: BbProviderContext, providerId?: BbProviderId) {
  const [entries, { providers }] = await Promise.all([
    context.client.providers.catalog(), context.client.system.providerStates({ hostId: context.hostId, providerId }),
  ]);
  const ids = providerId ? [providerId] : BB_PROVIDER_IDS;
  return ids.map((id) => {
    const state = providers.find((row) => row.providerId === id);
    return { status: describe(id, entries.find((entry) => entry.id === id), state), state };
  });
}

interface SignIn { client: BbProviderSdk; hostId: string; terminalId: string }

export function createBbProviders(options: {
  getContext(): BbProviderContext | undefined;
  terminalCwd: string;
  profileDirectory: string;
}) {
  const terminals = new Map<BbProviderId, Promise<SignIn>>();
  const starts = new Map<BbProviderId, Promise<InstallJob>>();
  const shutdown = new AbortController();
  const privateInstalls = new Map<PrivateProvider, Promise<void>>();
  const privateStates = new Map<PrivateProvider, BbProviderInstallState['status']>();

  async function startPrivateInstall(context: BbProviderContext, id: PrivateProvider): Promise<BbProviderInstallState> {
    const previous = privateStates.get(id);
    if (privateInstalls.has(id) || previous === 'restart_required') { return { status: previous ?? 'running' }; }
    const [row] = await resolveStatus(context, id);
    if (privateInstalls.has(id)) { return { status: privateStates.get(id) ?? 'running' }; }
    if (!row?.status.canInstall) { throw new Error('A private provider installation is unavailable.'); }
    privateStates.set(id, 'running');
    const { signal } = shutdown;
    const job = (async () => {
      try {
        await privateInstallers[id](options.profileDirectory, signal);
        for (let attempt = 0; attempt < 3; attempt += 1) {
          const [current] = await resolveStatus(context, id);
          if (current?.status.health === 'detected' && (id !== 'acp-opencode' || current.status.version === OPEN_CODE_VERSION)) {
            privateStates.set(id, 'completed');
            return;
          }
          await delay(1000, undefined, { signal });
        }
        // The pinned BB release caches absent installed-only providers for five
        // minutes. A fresh runtime will check the actual binary immediately.
        privateStates.set(id, 'restart_required');
      } catch {
        privateStates.set(id, 'failed');
      } finally {
        privateInstalls.delete(id);
      }
    })();
    privateInstalls.set(id, job);
    return { status: 'running' };
  }

  async function startSignIn(context: BbProviderContext, id: BbProviderId, consent: boolean) {
    if (id === 'codex' && !consent) { return { ok: false, error: 'Confirm how Codex uses questions and material text.' } as const; }
    let opening = terminals.get(id);
    if (!opening) {
      opening = (async () => {
        const [row] = await resolveStatus(context, id);
        const argv = row?.status.canSignIn ? loginArgv(id, row.state) : undefined;
        if (!argv) { throw new Error('No native sign-in is available'); }
        if (!isAbsolute(options.terminalCwd)) { throw new Error('The native setup folder is invalid'); }
        await mkdir(options.terminalCwd, { recursive: true, mode: 0o700 });
        const { id: terminalId } = await context.client.terminals.create({
          scope: { kind: 'host_path', hostId: context.hostId, cwd: options.terminalCwd },
          title: `SKAZ setup for ${NAME[id]}`, rows: 20, cols: 88, start: { mode: 'argv', argv },
        });
        return { client: context.client, hostId: context.hostId, terminalId };
      })();
      terminals.set(id, opening);
    }
    try {
      const active = await opening;
      if (active.client !== context.client || active.hostId !== context.hostId) {
        terminals.delete(id);
        return { ok: false, error: 'Native setup was interrupted. Start again.' } as const;
      }
      return { ok: true, action: 'startSignIn' } as const;
    } catch {
      if (terminals.get(id) === opening) { terminals.delete(id); }
      return { ok: false, error: 'Could not start native provider setup.' } as const;
    }
  }

  async function startInstall(context: BbProviderContext, id: BbProviderId, kind: 'install' | 'update'): Promise<BbProviderInstallState> {
    let started = starts.get(id);
    if (!started) {
      started = (async () => {
        const [row] = await resolveStatus(context, id);
        if (!(kind === 'install' ? row?.status.canInstall : row?.status.canUpdate)) {
          throw new Error('No managed installation is available');
        }
        return context.client.hosts.experimental_startProviderCliInstall({ hostId: context.hostId, provider: id, actionKind: kind });
      })();
      starts.set(id, started);
    }
    try { return { status: (await started).state }; } finally {
      if (starts.get(id) === started) { starts.delete(id); }
    }
  }

  async function readSignIn(context: BbProviderContext, id: BbProviderId, sinceSeq: number): Promise<BbProviderSignInOutput> {
    const active = await terminals.get(id);
    if (!active || active.client !== context.client || active.hostId !== context.hostId) {
      return { status: 'disconnected', nextSeq: sinceSeq, exitCode: null, output: '' };
    }
    const output = await active.client.terminals.output({ terminalId: active.terminalId, sinceSeq, limitChunks: 32, tailBytes: 8192 });
    const status = output.status === 'exited' ? 'finished' : output.status;
    if (status === 'finished' || status === 'disconnected') { terminals.delete(id); }
    return {
      status, nextSeq: output.nextSeq, exitCode: output.exitCode,
      output: stripVTControlCharacters(Buffer.concat(output.chunks.map((chunk) => Buffer.from(chunk.dataBase64, 'base64'))).toString('utf8')),
    };
  }

  async function closeSignIn(id: BbProviderId) {
    const pending = terminals.get(id);
    terminals.delete(id);
    const active = await pending;
    if (active) { await active.client.terminals.close({ terminalId: active.terminalId, mode: 'force' }); }
  }

  async function providerStatuses(context: BbProviderContext, id?: BbProviderId) {
    const rows = await resolveStatus(context, id);
    return rows.map(({ status }) => {
      if (status.id !== 'codex' && privateStates.get(status.id) === 'restart_required') {
        if (status.health === 'detected') { privateStates.set(status.id, 'completed'); }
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
      try { await closeSignIn(payload.providerId); } catch {
        return { ok: false, error: 'The native setup could not be closed.' };
      }
      return { ok: true, action: 'cancelSignIn' };
    }
    const context = options.getContext();
    if (!context) { return { ok: false, error: 'The private agent service is starting. Try again.' }; }
    const { client, hostId, projectId } = context;
    const { action, providerId } = payload;
    try {
      switch (action) {
        case 'statuses': {
          return { ok: true, action, providers: await providerStatuses(context, providerId) };
        }
        case 'setEnabled': {
          await client.providers.setEnabled({ providerId, enabled: payload.enabled });
          return { ok: true, action, providers: await providerStatuses(context, providerId) };
        }
        case 'models': {
          const response = await client.providers.models({ hostId, projectId, providerId, selectedModel: payload.selectedModel });
          if (response.modelLoadError) { return { ok: false, error: 'The provider could not list its models.' }; }
          const entries = new Map([...response.selectedOnlyModels, ...response.models].map((model) => [model.model, model]));
          return { ok: true, action, models: Array.from(entries.values(), (model) => ({
            id: model.model, displayName: model.displayName, routeProviderId: model.routeProviderId ?? null,
            reasoning: model.supportedReasoningEfforts.map(({ reasoningEffort }) => reasoningEffort),
            defaultReasoning: model.defaultReasoningEffort, isDefault: model.isDefault,
          })) };
        }
        case 'install': {
          const install = providerId !== 'codex' && payload.kind === 'install'
            ? await startPrivateInstall(context, providerId)
            : await startInstall(context, providerId, payload.kind);
          return { ok: true, action, install };
        }
        case 'installStatus': {
          if (providerId !== 'codex') { return { ok: true, action, install: { status: privateStates.get(providerId) ?? 'idle' } }; }
          const jobs = await client.hosts.experimental_providerCliInstallJobs.list({ hostId });
          const current = jobs.find((job) => job.provider === providerId);
          return { ok: true, action, install: { status: current?.state ?? 'idle' } };
        }
        case 'startSignIn': return await startSignIn(context, providerId, payload.consent);
        case 'signInOutput': return { ok: true, action, signIn: await readSignIn(context, providerId, payload.sinceSeq) };
        case 'signInInput': {
          const active = await terminals.get(providerId);
          if (!active || active.client !== client || active.hostId !== hostId) { return { ok: false, error: 'Native setup is no longer active.' }; }
          await client.terminals.input({ terminalId: active.terminalId, dataBase64: Buffer.from(payload.input, 'utf8').toString('base64') });
          return { ok: true, action };
        }
      }
    } catch {
      return { ok: false, error: 'The native provider operation did not complete. Check its status and try again.' };
    }
  }

  return {
    dispatch,
    async close() {
      shutdown.abort();
      await Promise.allSettled([...privateInstalls.values(), ...Array.from(terminals.keys(), closeSignIn)]);
    },
  };
}
