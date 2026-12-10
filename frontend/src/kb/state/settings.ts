import { createStore } from 'zustand/vanilla';
import type { StoreApi } from 'zustand/vanilla';
import type {
  KbAbout, KbDecisionProviderUpdate, KbDecisions, KbKeys, KbPrivacy, KbSettingsHealth, KbSkills, KbSpeechSettings, KbSpeechSettingsUpdate, KbWikiSettings, KbWikiSettingsUpdate,
} from '../../api/kb/types.gen';
import type { HealthSectionId, KeyProviderId } from '../api/names';
import { errorText } from '../api/client';
import type { KbClient } from '../api/client';
import type { ActionResult } from './library';
import type { SettingsSection } from './ui';
import { readMe, switchMe } from '../me/api';
import type { MeSettings } from '../me/api';

/** One backend-backed piece of settings: its value, or the reason it could not be read. */
export interface Remote<T> {
  value: T | null;
  error: string | null;
}

const empty = <T,>(): Remote<T> => ({ value: null, error: null });

export interface SettingsData {
  health: Remote<KbSettingsHealth>;
  keys: Remote<KbKeys>;
  speech: Remote<KbSpeechSettings>;
  wiki: Remote<KbWikiSettings>;
  decisions: Remote<KbDecisions>;
  privacy: Remote<KbPrivacy>;
  about: Remote<KbAbout>;
  skills: Remote<KbSkills>;
  /** N6 «Я» (Me): the master switch and the list of skills (texts are read when one is opened). */
  me: Remote<MeSettings>;
}

export interface SettingsActions {
  loadHealth: () => Promise<void>;
  healthAction: (problemId: string, actionId: string) => Promise<ActionResult>;
  loadKeys: () => Promise<void>;
  saveKey: (provider: KeyProviderId, key: string) => Promise<ActionResult>;
  checkKey: (provider: KeyProviderId) => Promise<ActionResult>;
  loadSpeech: () => Promise<void>;
  updateSpeech: (patch: KbSpeechSettingsUpdate) => Promise<ActionResult>;
  /** Delete the downloaded Whisper model; answers the bytes freed. */
  deleteLocalModel: () => Promise<ActionResult<number>>;
  loadWiki: () => Promise<void>;
  updateWiki: (patch: KbWikiSettingsUpdate) => Promise<ActionResult>;
  loadDecisions: () => Promise<void>;
  setDecisionProvider: (update: KbDecisionProviderUpdate) => Promise<ActionResult>;
  downloadDecisionModel: () => Promise<ActionResult>;
  cancelDecisionModel: () => Promise<ActionResult>;
  loadPrivacy: () => Promise<void>;
  loadAbout: () => Promise<void>;
  /** 0.3.1 H: SKAZ's own skills and, per agent, whether its answers carry them. */
  loadSkills: () => Promise<void>;
  /** Switch one skill; the answer is the whole list with the new status per agent (no reopening). */
  setSkillEnabled: (skillId: string, enabled: boolean) => Promise<ActionResult>;
  /** N6: «Я» — read it, or switch all of it on/off for every agent. */
  loadMe: () => Promise<void>;
  setMeEnabled: (enabled: boolean) => Promise<ActionResult>;
}

export type SettingsStore = StoreApi<SettingsData & SettingsActions>;

/** Health section ids (S3) ↔ the settings menu (U1). */
export const HEALTH_TO_SECTION: Record<HealthSectionId, SettingsSection> = {
  accounts: 'conn', models: 'models', speech: 'rec', wiki: 'wiki', storage: 'storage', privacy: 'privacy', appearance: 'look', about: 'about',
};

const loaded = (r: { value: unknown; error: string | null }) => r.value !== null || r.error !== null;

const healthQuery = () => (typeof window.skaz?.bbProvider === 'function' ? { include_agents: false } : {});

export function createSettingsStore(client: KbClient): SettingsStore {
  return createStore<SettingsData & SettingsActions>()((set, get) => {
    const read = async <K extends keyof SettingsData>(key: K, fn: () => Promise<NonNullable<SettingsData[K]['value']>>) => {
      try {
        const value = await fn();
        set(() => ({ [key]: { value, error: null } }));
      } catch (error) {
        set((s) => ({ [key]: { value: s[key].value, error: errorText(error) } }));
      }
    };
    const write = async <K extends keyof SettingsData>(key: K, fn: () => Promise<NonNullable<SettingsData[K]['value']> | void>): Promise<ActionResult> => {
      try {
        const value = await fn();
        if (value) { set(() => ({ [key]: { value, error: null } })); }
        return { ok: true, value: undefined };
      } catch (error) {
        return { ok: false, error: errorText(error) };
      }
    };
    const loadKeys = () => read('keys', () => client.call('GET /kb/settings/keys'));
    const loadHealth = () => read('health', () => client.call('GET /kb/settings/health', { query: healthQuery() }));
    // A key changes what other sections can do (decisions through OpenRouter, Soniox speech, the
    // problem plates, privacy): re-read the ones already on screen, so the status follows at once.
    const followKeys = async () => {
      const s = get();
      await Promise.all([
        loaded(s.decisions) ? read('decisions', () => client.call('GET /kb/decisions')) : undefined,
        loaded(s.speech) ? read('speech', () => client.call('GET /kb/settings/speech')) : undefined,
        loaded(s.privacy) ? read('privacy', () => client.call('GET /kb/settings/privacy')) : undefined,
        loadHealth(),
      ]);
    };
    return {
      health: empty(), keys: empty(), speech: empty(), wiki: empty(), decisions: empty(), privacy: empty(), about: empty(), skills: empty(), me: empty(),

      loadHealth,
      healthAction: (problemId, actionId) => write('health', () =>
        client.call('POST /kb/settings/health/{problem_id}/{action_id}',
          { path: { problem_id: problemId, action_id: actionId }, query: healthQuery() })),
      loadKeys,
      saveKey: async (provider, key) => {
        const res = await write('keys', async () => { await client.call('PUT /kb/settings/keys/{provider}', { path: { provider }, body: { key } }); });
        if (res.ok) { await Promise.all([loadKeys(), followKeys()]); }
        return res;
      },
      checkKey: async (provider) => {
        const res = await write('keys', async () => {
          const row = await client.call('POST /kb/settings/keys/{provider}/check', { path: { provider } });
          set((s) => ({ keys: { value: s.keys.value ? { providers: s.keys.value.providers.map((p) => (p.id === row.id ? row : p)) } : null, error: null } }));
        });
        if (res.ok) { await followKeys(); }
        return res;
      },
      loadSpeech: () => read('speech', () => client.call('GET /kb/settings/speech')),
      updateSpeech: (patch) => write('speech', () => client.call('PUT /kb/settings/speech', { body: patch })),
      deleteLocalModel: async () => {
        try {
          const result = await client.call('DELETE /kb/settings/speech/local-model');
          set({ speech: { value: result.speech, error: null } });
          return { ok: true, value: result.deleted_bytes };
        } catch (error) {
          return { ok: false, error: errorText(error) };
        }
      },
      loadWiki: () => read('wiki', () => client.call('GET /kb/settings/wiki')),
      updateWiki: (patch) => write('wiki', () => client.call('PUT /kb/settings/wiki', { body: patch })),
      loadDecisions: () => read('decisions', () => client.call('GET /kb/decisions')),
      setDecisionProvider: (update) => write('decisions', () => client.call('PUT /kb/decisions/provider', { body: update })),
      downloadDecisionModel: () => write('decisions', () => client.call('POST /kb/decisions/local/download')),
      cancelDecisionModel: () => write('decisions', () => client.call('POST /kb/decisions/local/cancel')),
      loadPrivacy: () => read('privacy', () => client.call('GET /kb/settings/privacy')),
      loadAbout: () => read('about', () => client.call('GET /kb/settings/about')),
      loadSkills: () => read('skills', () => client.call('GET /kb/settings/skills')),
      setSkillEnabled: (skillId, enabled) => write('skills', () =>
        client.call('PUT /kb/settings/skills/{skill_id}', { path: { skill_id: skillId }, body: { enabled } })),
      loadMe: () => read('me', () => readMe(client)),
      setMeEnabled: (enabled) => write('me', () => switchMe(client, enabled)),
    };
  });
}
