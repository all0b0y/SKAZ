import { createStore } from 'zustand/vanilla';
import type { StoreApi } from 'zustand/vanilla';
import type { KbAgent, KbAgentLoginResult, KbAgents, KbInstallLine, KbInstallTask, KbModelChange } from '../../api/kb/types.gen';
import type { EngineId } from '../api/names';
import { errorText, KbApiError } from '../api/client';
import type { KbClient } from '../api/client';
import type { ActionResult, Load } from './library';
import { longPoll } from './poll';
import { providerEnabled } from './modelAvailability';
import { createBbAgentCatalog, NATIVE_ENGINE_ORDER } from './bbAgentCatalog';
import { isBbProviderEngine } from '../../api/bbProviders';

export interface InstallView {
  task: KbInstallTask;
  /** Every line seen so far (the long poll returns only new ones). */
  lines: Array<KbInstallLine>;
}

export interface AgentsData {
  agents: KbAgents | null;
  load: Load;
  error: string | null;
  /** Install/update/first-check logs by engine. */
  installs: Partial<Record<EngineId, InstallView>>;
  installDialog: EngineId | null;
  installDialogKind: 'install' | 'update';
  /** A read failure is not an installer failure or a confirmed stop. */
  installErrors: Partial<Record<EngineId, string>>;
  /** A check of this agent is on its way (one at a time per agent). */
  checking: Partial<Record<EngineId, boolean>>;
  /** A failed check cannot confirm the last displayed snapshot of this agent. */
  checkErrors: Partial<Record<EngineId, string>>;
  /** When this window last got a checked status of the agent (ms), for the automatic checks. */
  checkedAt: Partial<Record<EngineId, number>>;
  /** Sign-in started here and finishes outside SKAZ: the next return to the window checks at once. */
  awaitingSignIn: Partial<Record<EngineId, number>>;
  /** Accounts & keys v3: a sign-in started here, followed until it ends, then its result line. */
  signIns: Partial<Record<EngineId, SignInView>>;
}

/** A sign-in started from SKAZ: what to show while it is open and once SKAZ has checked it. */
export interface SignInView {
  state: 'waiting' | 'signed_in' | 'not_signed_in' | 'failed';
  method: 'terminal' | 'browser';
  /** The backend's line while waiting, then SKAZ's result line. */
  message: string;
  /** Codex: the sign-in page the backend returned for this sign-in (opened at once). */
  url: string | null;
}

/** Automatic checks (open, window focus) skip an agent checked less than this long ago. */
export const AUTO_CHECK_MIN_MS = 300_000;
/** How long a started sign-in keeps bypassing that limit. */
export const SIGN_IN_WAIT_MS = 15 * 60_000;

/** The result line once SKAZ has checked a finished sign-in (Accounts & keys v3). */
export function signInResult(name: string, method: 'terminal' | 'browser', ended: 'done' | 'failed', agent: KbAgent | null): SignInView {
  if (ended === 'done' && agent?.signed_in) { return { state: 'signed_in', method, message: `Signed in. ${name} is connected.`, url: null }; }
  if (ended === 'done') {
    return { state: 'not_signed_in', method, url: null,
      message: method === 'terminal' ? `${name} finished in Terminal, but it isn’t signed in yet. Try again.` : `${name} isn’t signed in yet. Try again.` };
  }
  return { state: 'failed', method, url: null,
    message: method === 'terminal' ? `${name} stopped before it finished in Terminal. Try again.` : 'The sign-in didn’t finish. Try again.' };
}
export type AutoCheckReason = 'open' | 'focus';

export interface AgentsActions {
  refresh: () => Promise<void>;
  setDefault: (engine: EngineId) => Promise<ActionResult>;
  install: (engine: EngineId, action?: 'install' | 'update' | 'first_check' | 'repair') => Promise<ActionResult>;
  showInstall: (engine: EngineId, kind?: 'install' | 'update') => void;
  closeInstallDialog: () => void;
  /** Window lifecycle, not dialog/card lifecycle. Stops only observation, never backend work. */
  startMonitoring: () => void;
  stopMonitoring: () => void;
  /** One store-owned reader per engine/task; returns its explicit observation stop. */
  followInstall: (engine: EngineId, taskId: string) => () => void;
  cancelInstall: (engine: EngineId) => Promise<ActionResult>;
  login: (engine: EngineId, consent?: boolean) => Promise<ActionResult<KbAgentLoginResult>>;
  /** Check now (the Check button, after install/sign-out); joins a check already on its way. */
  check: (engine: EngineId) => Promise<ActionResult<KbAgent>>;
  /**
   * Check by itself (Settings/agent menu opened, window focused): only a visible window, at most
   * once per AUTO_CHECK_MIN_MS per agent (a started sign-in bypasses it), never during an install.
   */
  autoCheck: (reason: AutoCheckReason, engines?: ReadonlyArray<EngineId>) => void;
  /** Sign out in SKAZ's own folder only (Codex, OpenCode); the backend refuses Claude Code and Hermes. */
  logout: (engine: EngineId) => Promise<ActionResult<KbAgent>>;
  /** 0.3.1 K2/K4: show / hide agents, providers and models in the picker; star models. */
  changeModels: (changes: Array<KbModelChange>) => Promise<ActionResult>;
  /** The backend kept this as the agent's last chat choice (models screen v2): mirror it locally. */
  noteLastChoice: (engine: EngineId, model: string | null, effort: string | null) => void;
}

export type AgentsStore = StoreApi<AgentsData & AgentsActions>;

export const ENGINE_ORDER: ReadonlyArray<EngineId> = ['codex', 'claude_code', 'hermes', 'opencode'];
export const ENGINE_NAME: Record<EngineId, string> = {
  codex: 'Codex', claude_code: 'Claude Code', hermes: 'Hermes Agent', opencode: 'OpenCode',
};

const DEFAULT_CLOCK = {
  now: () => Date.now(),
  hidden: () => typeof document !== 'undefined' && document.visibilityState === 'hidden',
};

export function agentOf(agents: KbAgents | null, engine: EngineId): KbAgent | undefined {
  return agents?.agents.find((a) => a.id === engine);
}

/**
 * The model that answers for `model` (bug 5): the chosen one, or — for "as set in the agent"
 * (`null`) — the agent's own current model, else the first it lists (the backend's same rule).
 */
export function answeringModel(agent: KbAgent | undefined, model: string | null | undefined) {
  if (!agent) { return undefined; }
  if (model) { return agent.models.find((m) => m.id === model); }
  return agent.models.find((m) => m.id === agent.current_model) ?? agent.models[0];
}

/**
 * Where the message field starts for `engine` (models screen v2): the model and reasoning last
 * chosen for it, while the agent still lists that model; else the agent's own current model.
 */
interface StartingChoice { engine: EngineId; model: string | null; effort: string | null }
interface InstallObservation { id: string; stop: () => void; cancel?: () => void }

export function startingChoice(agents: KbAgents, engine: EngineId): StartingChoice {
  const a = agentOf(agents, engine);
  const last = a?.last_choice;
  if (last && (last.model === null || a?.models.some((m) => m.id === last.model))) {
    const m = a?.models.find((x) => x.id === last.model);
    const effort = last.effort && m?.efforts.includes(last.effort) ? last.effort : m?.default_effort ?? null;
    return { engine, model: last.model, effort };
  }
  const model = a?.models.find((m) => m.id === a.current_model) ?? a?.models[0];
  return { engine, model: model?.id ?? null, effort: model?.default_effort ?? null };
}

/** The picker as it will look after `changes` (the backend's answer replaces it). */
function optimistic(agents: KbAgents, changes: Array<KbModelChange>): KbAgents {
  const next = structuredClone(agents);
  for (const c of changes) {
    const a = next.agents.find((x) => x.id === c.engine);
    if (!a) { continue; }
    const value = c.value ?? true;
    if (c.kind === 'agent') { a.visible = value; }
    else if (c.kind === 'provider') { const p = a.providers.find((x) => x.id === c.provider); if (p) { p.visible = value; } }
    else if (c.kind === 'model') { const m = a.models.find((x) => x.id === c.model); if (m) { m.selected = value; } }
    else if (c.kind === 'favorite') {
      next.favorites = next.favorites.filter((f) => !(f.engine === c.engine && f.model === c.model));
      if (value && c.model) { next.favorites.push({ engine: c.engine, model: c.model }); }
      const m = a.models.find((x) => x.id === c.model); if (m) { m.favorite = value; }
    } else {
      a.models.filter((m) => !c.provider || m.provider === c.provider)
        .forEach((m) => { m.selected = c.kind === 'defaults' ? m.default_visible : false; });
    }
    for (const m of a.models) { m.visible = m.selected && providerEnabled(a, m.provider); }
    for (const p of a.providers) { p.shown = a.models.filter((m) => m.provider === p.id && m.visible).length; }
  }
  return next;
}

export function createAgentsStore(client: KbClient, clock: { now: () => number; hidden: () => boolean } = DEFAULT_CLOCK): AgentsStore {
  const bb = createBbAgentCatalog(client);
  const engineOrder = bb ? NATIVE_ENGINE_ORDER : ENGINE_ORDER;
  return createStore<AgentsData & AgentsActions>()((set, get) => {
    const inflight = new Map<EngineId, Promise<ActionResult<KbAgent>>>();
    const following = new Map<EngineId, () => void>();
    const installsFollowing = new Map<EngineId, InstallObservation>();
    let monitoring = true;
    const putSignIn = (engine: EngineId, view: SignInView | null) => set((st) => {
      const { [engine]: _old, ...rest } = st.signIns;
      return { signIns: view ? { ...rest, [engine]: view } : rest };
    });
    /** Follow a started sign-in on the backend (no agent command runs there) and check as soon as it ends. */
    const follow = (engine: EngineId, method: 'terminal' | 'browser') => {
      following.get(engine)?.();
      const started = clock.now();
      // A stopped follower (a newer sign-in started) still gets the answer it was waiting for; it
      // must not act on it (C-12): no check, no result line, and the newer follower's stop stays.
      const ended = { cursor: null, changed: false, done: true } as const;
      const stop = longPoll<null>(async (_cursor, wait, signal) => {
        if (clock.now() - started > SIGN_IN_WAIT_MS) { putSignIn(engine, null); return ended; }
        const view = await client.call('GET /kb/agents/{engine}/sign-in', { path: { engine }, query: { wait } });
        if (signal.aborted) { return ended; }
        if (view.state === 'waiting') { return { cursor: null, changed: false }; }
        if (following.get(engine) === stop) { following.delete(engine); }
        if (view.state === 'idle') { putSignIn(engine, null); return ended; }
        const checked = await get().check(engine);
        if (signal.aborted) { return ended; }
        const name = ENGINE_NAME[engine];
        putSignIn(engine, signInResult(name, method, view.state, checked.ok ? checked.value : null));
        return { cursor: null, changed: true, done: true };
      }, null);
      following.set(engine, stop);
    };
    let reading: Promise<void> | null = null;
    // Identity changes on every individual status response, including failed checks. A catalog
    // read can still update the other agents, but it cannot confirm a row checked in the meantime.
    const statusWrites = new Map<EngineId, { agent?: KbAgent }>();
    const stamped = (engines: ReadonlyArray<EngineId>) => {
      const at = clock.now();
      return { ...get().checkedAt, ...Object.fromEntries(engines.map((e) => [e, at])) };
    };
    const settle = (agent: KbAgent) => {
      // A sign-in that went through (or a sign-out) ends the wait for it.
      if (agent.signed_in || agent.state === 'ready' || agent.state === 'not_installed') {
        const { [agent.id]: _done, ...rest } = get().awaitingSignIn;
        set({ awaitingSignIn: rest });
      }
    };
    const putAgent = (agent: KbAgent) => {
      statusWrites.set(agent.id, { agent });
      const agents = get().agents;
      const { [agent.id]: _error, ...checkErrors } = get().checkErrors;
      const patch: Partial<AgentsData> = { checkedAt: stamped([agent.id]), checkErrors };
      if (agents) { patch.agents = { ...agents, agents: agents.agents.map((a) => (a.id === agent.id ? agent : a)) }; }
      set(patch);
      settle(agent);
    };
    return {
      agents: null,
      load: 'idle',
      error: null,
      installs: {},
      installDialog: null,
      installDialogKind: 'install',
      installErrors: {},
      checking: {},
      checkErrors: {},
      checkedAt: {},
      awaitingSignIn: {},
      signIns: {},

      refresh: () => {
        reading ??= (async () => {
          const writesAtRead = new Map(statusWrites);
          const installsAtRead = get().installs;
          set({ load: 'loading' });
          try {
            const catalog = bb ? await bb.read() : await client.call('GET /kb/agents');
            const { agents: previous, checking, checkErrors } = get();
            const accepts = (id: EngineId) => !checking[id] && statusWrites.get(id) === writesAtRead.get(id);
            const current = new Map(previous?.agents.map((agent) => [agent.id, agent]));
            const rows = new Map(catalog.agents.map((agent) => [agent.id, accepts(agent.id)
              ? agent : current.get(agent.id) ?? statusWrites.get(agent.id)?.agent ?? agent]));
            for (const [id, agent] of current) {
              if (!rows.has(id) && !accepts(id)) { rows.set(id, agent); }
            }
            const accepted = catalog.agents.filter((agent) => accepts(agent.id));
            const confirmed = accepted.filter((agent) => agent.state !== 'preparing').map((agent) => agent.id);
            const remainingErrors = { ...checkErrors };
            for (const id of confirmed) { delete remainingErrors[id]; }
            set({ agents: { ...catalog, agents: Array.from(rows.values()) }, load: 'ready', error: null,
              checkedAt: stamped(confirmed), checkErrors: remainingErrors });
            accepted.forEach((agent) => {
              settle(agent);
              const current = get().installs[agent.id]?.task.id;
              const unchanged = current === installsAtRead[agent.id]?.task.id;
              if (monitoring && agent.install_task && (unchanged || current === agent.install_task)) {
                get().followInstall(agent.id, agent.install_task);
              }
            });
          } catch (error) {
            set({ load: get().agents ? 'ready' : 'error', error: errorText(error) });
          } finally {
            reading = null;
          }
        })();
        return reading;
      },

      setDefault: async (engine) => {
        try {
          const agents = bb ? await bb.setDefault(engine) : await client.call('PUT /kb/agents/default', { body: { engine } });
          set({ agents });
          return { ok: true, value: undefined };
        } catch (error) {
          return { ok: false, error: errorText(error) };
        }
      },

      install: async (engine, action = 'install') => {
        try {
          const task = await client.call('POST /kb/agents/{engine}/install', { path: { engine }, body: { action } });
          set((s) => ({ installs: { ...s.installs, [engine]: { task, lines: task.lines } }, installDialog: engine, installDialogKind: 'install' }));
          if (monitoring) { get().followInstall(engine, task.id); }
          return { ok: true, value: undefined };
        } catch (error) {
          return { ok: false, error: errorText(error) };
        }
      },

      showInstall: (engine, kind = 'install') => {
        set({ installDialog: engine, installDialogKind: kind });
        const id = get().installs[engine]?.task.id ?? agentOf(get().agents, engine)?.install_task;
        if (id && monitoring) { get().followInstall(engine, id); }
      },
      closeInstallDialog: () => set({ installDialog: null }),
      startMonitoring: () => {
        monitoring = true;
        for (const engine of engineOrder) {
          const view = get().installs[engine];
          if (view?.task.state === 'running') { get().followInstall(engine, view.task.id); }
        }
      },
      stopMonitoring: () => {
        monitoring = false;
        for (const owner of Array.from(installsFollowing.values())) { owner.stop(); }
      },
      followInstall: (engine, taskId) => {
        const active = installsFollowing.get(engine);
        if (active?.id === taskId) { return active.stop; }
        active?.stop();
        const current = get().installs[engine];
        if (!monitoring || (current?.task.id === taskId && current.task.state !== 'running')) { return () => {}; }
        const owner: InstallObservation = { id: taskId, stop: () => {
          owner.cancel?.();
          if (installsFollowing.get(engine) === owner) { installsFollowing.delete(engine); }
        } };
        installsFollowing.set(engine, owner);
        owner.cancel = longPoll<number>(async (after, wait, signal) => {
          const ended = { cursor: after, changed: false, done: true };
          try {
            const task = await client.call('GET /kb/agents/install/{task_id}', { path: { task_id: taskId }, query: { after, wait } });
            if (signal.aborted || installsFollowing.get(engine) !== owner) { return ended; }
            const prev = get().installs[engine];
            const previous = prev?.task.id === taskId ? prev.lines : [];
            const seen = new Set(previous.map((l) => l.seq));
            const lines = [...previous, ...task.lines.filter((l) => !seen.has(l.seq))];
            set((s) => {
              const { [engine]: _error, ...installErrors } = s.installErrors;
              return { installs: { ...s.installs, [engine]: { task, lines } }, installErrors };
            });
            if (task.state !== 'running') {
              owner.stop();
              void get().check(engine);
            }
            return { cursor: task.cursor, changed: task.cursor > after, done: task.state !== 'running' };
          } catch (error) {
            if (signal.aborted || installsFollowing.get(engine) !== owner) { return ended; }
            set((s) => ({ installErrors: { ...s.installErrors, [engine]: errorText(error) } }));
            if (error instanceof KbApiError && error.status === 404) { owner.stop(); return ended; }
            throw error; // the shared long-poll backs off, without inventing a task outcome
          }
        }, current?.task.id === taskId ? current.task.cursor : 0);
        return owner.stop;
      },

      cancelInstall: async (engine) => {
        const view = get().installs[engine];
        if (!view) { return { ok: true, value: undefined }; }
        try {
          const task = await client.call('POST /kb/agents/install/{task_id}/cancel', { path: { task_id: view.task.id } });
          if (get().installs[engine]?.task.id === task.id) {
            installsFollowing.get(engine)?.stop();
            set((s) => {
              const previous = s.installs[engine]?.lines ?? [];
              const seen = new Set(previous.map((line) => line.seq));
              const lines = [...previous, ...task.lines.filter((line) => !seen.has(line.seq))];
              const { [engine]: _error, ...installErrors } = s.installErrors;
              return { installs: { ...s.installs, [engine]: { task, lines } }, installErrors };
            });
          }
          return { ok: true, value: undefined };
        } catch (error) {
          return { ok: false, error: errorText(error) };
        }
      },

      login: async (engine, consent) => {
        try {
          const res = await client.call('POST /kb/agents/{engine}/login', { path: { engine }, body: consent ? { consent: true } : {} });
          // The sign-in finishes in the browser/Terminal: SKAZ follows it and checks as soon as it ends;
          // coming back to the window checks it too.
          set((st) => ({ awaitingSignIn: { ...st.awaitingSignIn, [engine]: clock.now() } }));
          putSignIn(engine, { state: 'waiting', method: res.method, message: res.message, url: res.url });
          follow(engine, res.method);
          return { ok: true, value: res };
        } catch (error) {
          return { ok: false, error: errorText(error) };
        }
      },

      changeModels: async (changes) => {
        // Shown at once: a star or a check box answers the click, then the backend's answer wins.
        const before = get().agents;
        if (before) { set({ agents: optimistic(before, changes) }); }
        try {
          const agents = bb ? await bb.changeModels(changes) : await client.call('PATCH /kb/agents/models', { body: { changes } });
          set({ agents });
          return { ok: true, value: undefined };
        } catch (error) {
          if (before) { set({ agents: before }); }
          return { ok: false, error: errorText(error) };
        }
      },

      noteLastChoice: (engine, model, effort) => {
        const agents = get().agents;
        if (!agents) { return; }
        set({ agents: { ...agents, agents: agents.agents.map((a) => (a.id === engine ? { ...a, last_choice: { model, effort } } : a)) } });
      },
      logout: async (engine) => {
        try {
          const agent = await client.call('POST /kb/agents/{engine}/logout', { path: { engine } });
          putAgent(agent);
          putSignIn(engine, null);
          return { ok: true, value: agent };
        } catch (error) {
          return { ok: false, error: errorText(error) };
        }
      },

      check: (engine) => {
        if (bb) {
          return (async () => {
            if (!isBbProviderEngine(engine)) { return { ok: false, error: 'This agent is unavailable.' }; }
            await get().refresh();
            const agent = agentOf(get().agents, engine);
            return !get().error && agent ? { ok: true, value: agent } : { ok: false, error: get().error ?? 'Agent status unavailable.' };
          })();
        }
        const running = inflight.get(engine);
        if (running) { return running; }
        const done = (async (): Promise<ActionResult<KbAgent>> => {
          set((st) => ({ checking: { ...st.checking, [engine]: true } }));
          try {
            const agent = await client.call('POST /kb/agents/{engine}/check', { path: { engine } });
            putAgent(agent);
            return { ok: true, value: agent };
          } catch (error) {
            const message = errorText(error);
            statusWrites.set(engine, {});
            set((st) => ({ checkErrors: { ...st.checkErrors, [engine]: message } }));
            return { ok: false, error: message };
          } finally {
            inflight.delete(engine);
            set((st) => ({ checking: { ...st.checking, [engine]: false } }));
          }
        })();
        inflight.set(engine, done);
        return done;
      },

      autoCheck: (_reason, engines = engineOrder) => {
        if (clock.hidden()) { return; }
        const st = get();
        if (!st.agents) { void st.refresh(); return; }
        if (reading) { return; } // a full read is on its way: it checks every agent
        const now = clock.now();
        for (const engine of engines) {
          if (!st.agents.agents.some((a) => a.id === engine)) { continue; } // an agent this backend doesn't list
          if (st.installs[engine]?.task.state === 'running') { continue; }
          const signIn = st.awaitingSignIn[engine];
          const waiting = signIn !== undefined && now - signIn < SIGN_IN_WAIT_MS;
          const last = st.checkedAt[engine];
          if (!waiting && last !== undefined && now - last < AUTO_CHECK_MIN_MS) { continue; }
          void get().check(engine);
        }
      },
    };
  });
}
