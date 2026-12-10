import { contextBridge, ipcRenderer, webUtils } from 'electron';
import { CHANNELS } from './channels';
import type { BbLiveAssistantText } from '../frontend/src/api/bbChat';
import { createPreloadIntakeBoundary } from './nativeIntake041/preloadBoundary';
import { systemAudioSupported } from './systemAudio';
import type {
  AudioFileChoice,
  BackendStatus,
  BridgeApi,
  BridgeRequest,
  CaptureState,
  DictationResult,
  JsonResponse,
  MaterialFileChoice,
  MediaAccess,
  NativeIntakeApi,
  RevealTarget,
  UpdateState,
  TextFileSave,
} from '../frontend/src/api/bridge';

// The only object exposed to the renderer. Context isolation is on and node
// integration is off, so this is the entire trusted surface. No token, no port,
// no filesystem, no shell — just the narrow backend request channels and status.

const api: BridgeApi = {
  bbExportItems: (request) => ipcRenderer.invoke(CHANNELS.bbExportItems, request),
  bbWatch: (id) => ipcRenderer.invoke(CHANNELS.bbWatch, id),
  onBbChanged: (receive) => {
    const listener = (_event: unknown, chatId: string, text?: BbLiveAssistantText) => receive(chatId, text);
    ipcRenderer.on(CHANNELS.bbChanged, listener);
    return () => ipcRenderer.removeListener(CHANNELS.bbChanged, listener);
  },
  bbStatus: () => ipcRenderer.invoke(CHANNELS.bbStatus),
  bbChat: (request) => ipcRenderer.invoke(CHANNELS.bbChat, request),
  bbProvider: (request) => ipcRenderer.invoke(CHANNELS.bbProvider, request),
  bbCapability: (request) => ipcRenderer.invoke(CHANNELS.bbCapability, request),
  share: (item) => ipcRenderer.invoke(CHANNELS.share, item.kind === 'text'
    ? { kind: 'text', text: item.text } : { kind: item.kind, id: item.id }),
  openNative: (sessionId, sampleRate) => ipcRenderer.invoke(CHANNELS.nativeOpen, sessionId, sampleRate),
  sendNativeAudio: (sessionId, meta, pcm) => ipcRenderer.invoke(CHANNELS.nativeAudio, sessionId, meta, pcm),
  endNative: (sessionId, action) => ipcRenderer.invoke(CHANNELS.nativeEnd, sessionId, action),
  onNativeFailure(listener) {
    const handler = (_event: unknown, failure: Parameters<typeof listener>[0]): void => listener(failure);
    ipcRenderer.on(CHANNELS.nativeFailure, handler);
    return () => ipcRenderer.removeListener(CHANNELS.nativeFailure, handler);
  },
  request<T = unknown>(req: BridgeRequest): Promise<JsonResponse<T>> {
    return ipcRenderer.invoke(CHANNELS.request, req) as Promise<JsonResponse<T>>;
  },
  dictate(wav: ArrayBuffer, language?: string): Promise<JsonResponse<DictationResult>> {
    return ipcRenderer.invoke(CHANNELS.dictate, wav, language) as Promise<JsonResponse<DictationResult>>;
  },
  saveTextFile(file: TextFileSave): Promise<{ saved: boolean; path?: string }> {
    return ipcRenderer.invoke(CHANNELS.saveTextFile, { suggested_name: file.suggested_name, text: file.text }) as Promise<{ saved: boolean; path?: string }>;
  },
  chooseMaterialFiles(): Promise<Array<MaterialFileChoice>> {
    return ipcRenderer.invoke(CHANNELS.chooseMaterialFiles) as Promise<Array<MaterialFileChoice>>;
  },
  nativeIntake: createPreloadIntakeBoundary({
    getPathForFile: (file) => webUtils.getPathForFile(file),
    invoke: (channel, ...args) => ipcRenderer.invoke(channel, ...args),
    channels: {
      chooseMaterialFiles: CHANNELS.chooseMaterialBatch,
      droppedMaterialFiles: CHANNELS.droppedMaterialFiles,
      validateClipboardImage: CHANNELS.validateClipboardImage,
      importSelection: CHANNELS.importMaterialSelection,
      imagePreview: CHANNELS.materialImagePreview,
    },
  }) as NativeIntakeApi,
  openLogsFolder(): Promise<boolean> {
    return ipcRenderer.invoke(CHANNELS.openLogsFolder) as Promise<boolean>;
  },
  // Only where System Settings has these panes (macOS): elsewhere the button is not offered at all.
  ...(process.platform === 'darwin' ? {
    openSystemAudioSettings(pane: 'microphone' | 'system-audio'): Promise<boolean> {
      return ipcRenderer.invoke(CHANNELS.openSystemAudioSettings, pane) as Promise<boolean>;
    },
    mediaAccess(): Promise<MediaAccess> {
      return ipcRenderer.invoke(CHANNELS.mediaAccess) as Promise<MediaAccess>;
    },
  } : {}),
  restartBackend(): Promise<boolean> {
    return ipcRenderer.invoke(CHANNELS.restartBackend) as Promise<boolean>;
  },
  chooseExportFolder(): Promise<string | null> {
    return ipcRenderer.invoke(CHANNELS.chooseExportFolder) as Promise<string | null>;
  },
  showInFinder(target: RevealTarget): Promise<boolean> {
    return ipcRenderer.invoke(CHANNELS.showInFinder, target) as Promise<boolean>;
  },
  openInObsidian(target, options) {
    return ipcRenderer.invoke(CHANNELS.openInObsidian, target, { restart: options?.restart === true }) as ReturnType<NonNullable<BridgeApi['openInObsidian']>>;
  },
  updateState(): Promise<UpdateState> {
    return ipcRenderer.invoke(CHANNELS.updateGet) as Promise<UpdateState>;
  },
  checkForUpdates(): Promise<UpdateState> {
    return ipcRenderer.invoke(CHANNELS.updateCheck) as Promise<UpdateState>;
  },
  prepareUpdate(): Promise<UpdateState> {
    return ipcRenderer.invoke(CHANNELS.updatePrepare) as Promise<UpdateState>;
  },
  cancelUpdate(): Promise<UpdateState> {
    return ipcRenderer.invoke(CHANNELS.updateCancel) as Promise<UpdateState>;
  },
  installUpdate(): Promise<boolean> {
    return ipcRenderer.invoke(CHANNELS.updateInstall) as Promise<boolean>;
  },
  onUpdateState(listener: (state: UpdateState) => void): () => void {
    const handler = (_event: unknown, state: UpdateState): void => listener(state);
    ipcRenderer.on(CHANNELS.updateState, handler);
    return () => ipcRenderer.removeListener(CHANNELS.updateState, handler);
  },
  chooseStorageRoot(): Promise<string | null> {
    return ipcRenderer.invoke(CHANNELS.chooseStorageRoot) as Promise<string | null>;
  },
  chooseAudioFile(): Promise<AudioFileChoice | null> {
    return ipcRenderer.invoke(CHANNELS.chooseAudioFile) as Promise<AudioFileChoice | null>;
  },
  droppedMediaFile(file: File): AudioFileChoice | null {
    const path = webUtils.getPathForFile(file);
    // Sandboxed preloads cannot import Node path/url. Metadata is read by the backend.
    return path ? { path, name: file.name } : null;
  },
  getBackendStatus(): Promise<BackendStatus> {
    return ipcRenderer.invoke(CHANNELS.status) as Promise<BackendStatus>;
  },
  onBackendStatus(listener: (status: BackendStatus) => void): () => void {
    const handler = (_event: unknown, status: BackendStatus): void => listener(status);
    ipcRenderer.on(CHANNELS.statusEvent, handler);
    return () => ipcRenderer.removeListener(CHANNELS.statusEvent, handler);
  },
  reportCaptureState(state: CaptureState): void {
    ipcRenderer.send(CHANNELS.captureState, state);
  },
  onPrepareQuit(listener) {
    const handler = (_event: unknown, id: unknown): void => {
      if (!Number.isSafeInteger(id)) { return; }
      void Promise.resolve().then(listener).then(
        (saved) => ipcRenderer.send(CHANNELS.quitPrepared, id, saved === true),
        () => ipcRenderer.send(CHANNELS.quitPrepared, id, false),
      );
    };
    ipcRenderer.on(CHANNELS.prepareQuit, handler);
    return () => ipcRenderer.removeListener(CHANNELS.prepareQuit, handler);
  },
  getCloseQuits(): Promise<boolean> {
    return ipcRenderer.invoke(CHANNELS.closeQuitsGet) as Promise<boolean>;
  },
  setCloseQuits(on: boolean): Promise<boolean> {
    return ipcRenderer.invoke(CHANNELS.closeQuitsSet, on) as Promise<boolean>;
  },
  systemAudioSupported: systemAudioSupported(process.platform, process.getSystemVersion()),
  paperReader: {
    show: (url, bounds) => ipcRenderer.invoke(CHANNELS.paperShow, url, bounds) as Promise<boolean>,
    bounds: (bounds) => ipcRenderer.invoke(CHANNELS.paperBounds, bounds) as Promise<boolean>,
    hide: () => ipcRenderer.invoke(CHANNELS.paperHide) as Promise<boolean>,
    navigate: (action) => ipcRenderer.invoke(CHANNELS.paperNavigate, action) as Promise<boolean>,
    onState(listener) {
      const handler = (_event: unknown, state: Parameters<typeof listener>[0]): void => listener(state);
      ipcRenderer.on(CHANNELS.paperState, handler);
      return () => ipcRenderer.removeListener(CHANNELS.paperState, handler);
    },
  },
  onFullScreen(listener: (fullScreen: boolean) => void): () => void {
    const handler = (_event: unknown, on: unknown): void => listener(on === true);
    ipcRenderer.on(CHANNELS.fullScreen, handler);
    return () => ipcRenderer.removeListener(CHANNELS.fullScreen, handler);
  },
};

contextBridge.exposeInMainWorld('skaz', api);
