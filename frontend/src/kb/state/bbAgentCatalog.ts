import { BB_PROVIDER_BY_ENGINE, isBbProviderEngine } from '../../api/bbProviders';
import type { BbProviderEngine, BbProviderModel, BbProviderRequest, BbProviderResult, BbProviderStatus } from '../../api/bbProviders';
import type { KbAgent, KbAgents, KbBbPickerPrefs, KbModelChange } from '../../api/kb/types.gen';
import type { KbClient } from '../api/client';
import type { EngineId } from '../api/names';

export const NATIVE_ENGINE_ORDER: ReadonlyArray<BbProviderEngine> = ['codex', 'hermes', 'opencode'];
const NAME: Record<BbProviderEngine, string> = { codex: 'Codex', hermes: 'Hermes Agent', opencode: 'OpenCode' };
const INSTALL_DOCS: Record<BbProviderEngine, string> = {
  codex: 'https://developers.openai.com/codex/cli',
  hermes: 'https://hermesagent.com/docs/getting-started/installation',
  opencode: 'https://opencode.ai/docs/',
};

interface NativeRow { engine: BbProviderEngine; status: BbProviderStatus; models: Array<BbProviderModel>; modelError: string | null }

function section(engine: BbProviderEngine, model: string): string {
  if (engine === 'opencode' && model.includes('/')) { return model.split('/')[0] || engine; }
  if (engine === 'hermes' && model.includes(':')) {
    const [provider, endpoint] = model.split(':');
    if (provider === 'custom' && endpoint && model.split(':').length > 2) { return `custom:${endpoint}`; }
    return provider || engine;
  }
  return engine;
}

function legacyState(row: NativeRow): KbAgent['state'] {
  if (!row.status.enabled || row.status.health === 'unknown') { return 'unavailable'; }
  switch (row.status.health) {
    case 'ready': return 'ready';
    case 'detected': return row.models.length ? 'ready' : 'unavailable';
    case 'not_detected': case 'not_installed': return 'not_installed';
    case 'unauthenticated': case 'expired': return 'signed_out';
    case 'unsupported_version': return 'outdated';
    case 'needs_restart': return 'unavailable';
  }
}

function toCatalog(rows: Array<NativeRow>, prefs: KbBbPickerPrefs): KbAgents {
  const agents = rows.map((row): KbAgent => {
    const { engine, status } = row;
    const name = NAME[engine];
    const providers = new Map<string, NonNullable<KbAgent['providers']>[number]>();
    const favorites = new Set(prefs.favorites.filter((item) => item.engine === engine).map((item) => item.model));
    const models = row.models.map((model) => {
      const provider = section(engine, model.id);
      const key = `${engine}::${provider}`;
      let group = providers.get(provider);
      if (!group) {
        group = { id: provider, label: provider === engine ? name : provider, visible: prefs.providers[key] ?? true, shown: 0, total: 0 };
        providers.set(provider, group);
      }
      const defaultVisible = group.total < 50;
      const saved = prefs.provider_models[key];
      const selected = saved ? saved.includes(model.id) : prefs.models[`${engine}::${model.id}`] ?? defaultVisible;
      const visible = group.visible && selected;
      group.total++;
      if (visible) { group.shown++; }
      return {
        id: model.id, label: model.displayName, name: model.displayName, efforts: model.reasoning,
        default_effort: model.defaultReasoning, provider, provider_label: group.label, tag: null,
        visible, selected, default_visible: defaultVisible, favorite: favorites.has(model.id),
      };
    });
    const state = legacyState(row);
    return {
      id: engine, name, state, version: status.version, min_version: '', reason: row.modelError,
      installed: state !== 'not_installed' && status.health !== 'unknown' && status.health !== 'needs_restart', signed_in: status.health === 'ready',
      incompatible: state === 'outdated', visible: status.enabled && !prefs.hidden_agents.includes(engine),
      action: status.canInstall ? 'install' : status.canSignIn ? 'login' : 'check',
      models, providers: Array.from(providers.values()), current_model: row.models.find((model) => model.isDefault)?.id ?? null,
      last_choice: prefs.last_choices[engine] ?? null, install: { docs_url: INSTALL_DOCS[engine], manual_command: '', checked_on: '' },
      install_task: null, checked_at: new Date().toISOString(), first_run: null, questions: 'native',
    };
  });
  return { agents, default: prefs.default, favorites: prefs.favorites };
}

const ask = (request: BbProviderRequest): Promise<BbProviderResult> => window.skaz.bbProvider?.(request)
  ?? Promise.resolve({ ok: false, error: 'The private agent service is unavailable.' });

export function createBbAgentCatalog(client: KbClient) {
  if (typeof window === 'undefined' || typeof window.skaz?.bbProvider !== 'function') { return null; }
  let rows: Array<NativeRow> = [];
  return {
    async read() {
      const [prefs, result] = await Promise.all([client.call('GET /kb/agents/prefs'), ask({ action: 'statuses' })]);
      if (!result.ok || result.action !== 'statuses') { throw new Error(result.ok ? 'Provider status unavailable.' : result.error); }
      const byId = new Map(result.providers.map((row) => [row.id, row]));
      rows = await Promise.all(NATIVE_ENGINE_ORDER.map(async (engine): Promise<NativeRow> => {
        const providerId = BB_PROVIDER_BY_ENGINE[engine];
        const status = byId.get(providerId);
        if (!status) { throw new Error(`${NAME[engine]} did not report a status.`); }
        if (!status.enabled || (status.health !== 'ready' && status.health !== 'detected')) {
          return { engine, status, models: [], modelError: null };
        }
        try {
          const response = await ask({ action: 'models', providerId });
          if (response.ok && response.action === 'models') { return { engine, status, models: response.models, modelError: null }; }
        } catch { /* The provider can still show its known installation status. */ }
        return { engine, status, models: [], modelError: 'The provider could not list its models.' };
      }));
      return toCatalog(rows, prefs);
    },
    async setDefault(engine: EngineId) {
      if (!isBbProviderEngine(engine)) { throw new Error('Choose one of the supported agents.'); }
      const prefs = await client.call('PUT /kb/agents/prefs/default', { body: { engine } });
      return toCatalog(rows, prefs);
    },
    async changeModels(changes: Array<KbModelChange>) {
      const affected = new Set(changes.flatMap((change) => (change.kind === 'provider' || change.kind === 'defaults'
        || change.kind === 'hide_all') ? [change.engine] : []));
      const catalog = Object.fromEntries(rows.filter((row) => affected.has(row.engine))
        .map((row) => [row.engine, row.models.map((model) => model.id)]));
      const prefs = await client.call('PATCH /kb/agents/prefs/models', { body: { changes, catalog } });
      return toCatalog(rows, prefs);
    },
  };
}
