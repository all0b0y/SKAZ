import { createContext, useContext, useState } from 'react';
import type { ReactNode } from 'react';
import { useStore } from 'zustand';
import type { BridgeApi } from '../../api/bridge';
import type { KbAgents } from '../../api/kb/types.gen';
import { KbClient } from '../api/client';
import { nativeCapture } from '../recording/capture';
import type { CaptureFactory } from '../recording/capture';
import { createRecordingStore } from '../recording/recordingStore';
import type { RecordingActions, RecordingData, RecordingStore } from '../recording/recordingStore';
import { createAgentsStore } from './agents';
import type { AgentsActions, AgentsData, AgentsStore } from './agents';
import { createAgentUpdatesStore } from './agentUpdates';
import type { AgentUpdatesActions, AgentUpdatesData, AgentUpdatesStore } from './agentUpdates';
import { createBbSendIdentity } from './bbSendIdentity';
import { connectBbChats } from './bbChats';
import { createChatsStore } from './chats';
import type { ChatsActions, ChatsData, ChatsStore } from './chats';
import { createComposerBus } from './composer';
import type { ComposerBus, ComposerBusState } from './composer';
import { createFoldsStore } from './folds';
import type { FoldsStore } from './folds';
import { createLibraryStore } from './library';
import type { LibraryActions, LibraryData, LibraryStore } from './library';
import { createNotificationsStore } from './notifications';
import type { NotificationsActions, NotificationsData, NotificationsStore } from './notifications';
import { createPrefsStore } from './prefs';
import type { Prefs, PrefsActions, PrefsStore } from './prefs';
import { createSettingsStore } from './settings';
import type { SettingsActions, SettingsData, SettingsStore } from './settings';
import { createUiStore } from './ui';
import type { UiState, UiStore } from './ui';

/** Bridge methods the new interface uses when the host has them (Electron); tests pass a subset. */
type OptionalBridge = 'chooseStorageRoot' | 'getBackendStatus' | 'onBackendStatus' | 'restartBackend' | 'onPrepareQuit'
  | 'dictate' | 'share' | 'saveTextFile' | 'chooseMaterialFiles' | 'nativeIntake' | 'droppedMediaFile' | 'openLogsFolder' | 'openSystemAudioSettings'
  | 'openNative' | 'sendNativeAudio' | 'endNative' | 'onNativeFailure' | 'reportCaptureState'
  | 'chooseAudioFile' | 'systemAudioSupported' | 'mediaAccess' | 'chooseExportFolder' | 'showInFinder' | 'openInObsidian'
  | 'chooseMovedFile' | 'showMaterialFile'
  | 'updateState' | 'checkForUpdates' | 'prepareUpdate' | 'cancelUpdate' | 'installUpdate' | 'onUpdateState'
  | 'checkToolSource' | 'connectToolSource'
  | 'getCloseQuits' | 'setCloseQuits' | 'bbStatus' | 'bbChat' | 'bbProvider' | 'bbCapability' | 'bbWatch' | 'onBbChanged' | 'bbExportItems';

export type KbBridge = Pick<BridgeApi, 'request'> & Partial<Pick<BridgeApi, OptionalBridge>>;

export interface KbServices {
  bridge: KbBridge;
  client: KbClient;
  prefs: PrefsStore;
  folds: FoldsStore;
  library: LibraryStore;
  ui: UiStore;
  recording: RecordingStore;
  chats: ChatsStore;
  notifications: NotificationsStore;
  agents: AgentsStore;
  /** U1: agent updates SKAZ found by itself, their offers and the dot on Settings. */
  agentUpdates: AgentUpdatesStore;
  settings: SettingsStore;
  composer: ComposerBus;
}

const Ctx = createContext<KbServices | null>(null);

function safeStorage(): Storage | null {
  try { return window.localStorage; } catch { return null; }
}

/** The real capture pipeline when the bridge has the native audio methods (Electron), else none. */
function defaultCapture(bridge: KbServices['bridge']): CaptureFactory | null {
  const { openNative, sendNativeAudio, endNative, onNativeFailure } = bridge;
  if (!openNative || !sendNativeAudio || !endNative || !onNativeFailure) { return null; }
  return () => nativeCapture({ request: (input) => bridge.request(input), openNative, sendNativeAudio, endNative, onNativeFailure });
}

const agentStates = (a: KbAgents | null) => a?.agents.map((x) => `${x.id}:${x.state}`).join(',') ?? '';

export function createServices(
  bridge: KbServices['bridge'],
  storage: Storage | null = safeStorage(),
  options: { capture?: CaptureFactory | null } = {},
): KbServices {
  const client = new KbClient(bridge);
  const ui = createUiStore();
  const chats = createChatsStore(client);
  const library = createLibraryStore(client, {
    onForget: (id, { keepPanel }) => {
      // Answers already on screen stop citing it as if it were there (QA D4/B9).
      chats.getState().forget({ material: id });
      if (keepPanel) { return; }
      const { right, closeDoc } = ui.getState();
      const shows = right?.kind === 'live' ? right.materialId === id
        : right?.kind === 'doc' && right.target.type === 'material' && right.target.id === id;
      if (shows) { closeDoc(); }
    },
  });
  if (bridge.bbChat) {
    connectBbChats(chats, bridge.bbChat, client, bridge, createBbSendIdentity(storage, () => library.getState().library?.library_id ?? null));
  }
  const recording = createRecordingStore({
    client, bridge, ui,
    capture: options.capture !== undefined ? options.capture : defaultCapture(bridge),
    onMaterialsChanged: () => { void library.getState().loadContent(); },
  });
  const agents = createAgentsStore(client);
  const settings = createSettingsStore(client);
  // 0.3.1 H: whether an agent's answers carry a SKAZ skill follows its state (installed, updated,
  // checked) — re-read the skills already on screen when an agent's state changes, no reopening.
  agents.subscribe((next, prev) => {
    const loaded = settings.getState().skills;
    if (agentStates(next.agents) === agentStates(prev.agents) || (!loaded.value && !loaded.error)) { return; }
    void settings.getState().loadSkills();
  });
  return {
    bridge,
    client,
    prefs: createPrefsStore(storage),
    folds: createFoldsStore(storage),
    library,
    ui,
    recording,
    chats,
    notifications: createNotificationsStore(client),
    agents,
    agentUpdates: createAgentUpdatesStore(client, agents),
    settings,
    composer: createComposerBus(),
  };
}

/** Dependency root of the new interface: one client and one set of stores per app (or per test). */
export function KbServicesProvider({ services, bridge, children }: {
  services?: KbServices;
  bridge?: KbServices['bridge'];
  children: ReactNode;
}) {
  const [value] = useState<KbServices>(() => services ?? createServices(bridge ?? window.skaz));
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

/** The services when inside ``KbServicesProvider``, else null (components also rendered standalone in tests). */
export function useOptionalServices(): KbServices | null {
  return useContext(Ctx);
}

export function useServices(): KbServices {
  const value = useContext(Ctx);
  if (!value) { throw new Error('KbServicesProvider is missing'); }
  return value;
}

export function usePrefs<T>(selector: (state: Prefs & PrefsActions) => T): T {
  return useStore(useServices().prefs, selector);
}

/** A block's folded state in a chat (U2-a) and the way to change it; `byDefault` until the user chooses. */
export function useFold(key: string, byDefault: boolean): [boolean, (folded: boolean) => void] {
  const store = useServices().folds;
  const folded = useStore(store, (s) => s.folds[key] ?? byDefault);
  return [folded, (next) => store.getState().setFolded(key, next)];
}

export function useLibrary<T>(selector: (state: LibraryData & LibraryActions) => T): T {
  return useStore(useServices().library, selector);
}

export function useUi<T>(selector: (state: UiState) => T): T {
  return useStore(useServices().ui, selector);
}

export function useRecording<T>(selector: (state: RecordingData & RecordingActions) => T): T {
  return useStore(useServices().recording, selector);
}

export function useChats<T>(selector: (state: ChatsData & ChatsActions) => T): T {
  return useStore(useServices().chats, selector);
}

export function useNotifications<T>(selector: (state: NotificationsData & NotificationsActions) => T): T {
  return useStore(useServices().notifications, selector);
}

export function useAgents<T>(selector: (state: AgentsData & AgentsActions) => T): T {
  return useStore(useServices().agents, selector);
}

export function useAgentUpdates<T>(selector: (state: AgentUpdatesData & AgentUpdatesActions) => T): T {
  return useStore(useServices().agentUpdates, selector);
}

export function useSettings<T>(selector: (state: SettingsData & SettingsActions) => T): T {
  return useStore(useServices().settings, selector);
}

export function useComposerBus<T>(selector: (state: ComposerBusState) => T): T {
  return useStore(useServices().composer, selector);
}
