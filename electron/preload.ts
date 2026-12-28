import { contextBridge, ipcRenderer, webUtils } from 'electron';
import { CHANNELS } from './channels';
import type { BbCapabilityRequest, BbCapabilityResponse } from '../frontend/src/api/bbCapabilities';
import type { PaperChatListener, PaperDesktop } from './paperContract';
import { createPreloadIntakeBoundary } from './nativeIntake041/preloadBoundary';
import { systemAudioSupported } from './systemAudio';
import type {
  BackendStatus,
  BridgeApi,
  BridgeRequest,
  CaptureState,
  ChatFileResult,
  ChatFilesApi,
  JsonResponse,
  NativeIntakeApi,
  PaperReaderApi,
  PreloadNativeIntakeApi,
  UpdateState,
} from '../frontend/src/api/bridge';

type InvokeMethods = {
  [CHANNELS.bbWarmup]: PaperDesktop['warmup'];
  [CHANNELS.paperDraft]: PaperDesktop['draft'];
  [CHANNELS.paperCopy]: PaperDesktop['copyText'];
  [CHANNELS.paperPreferences]: PaperDesktop['preferences'];
  [CHANNELS.paperSetPreference]: PaperDesktop['setPreference'];
  [CHANNELS.paperSetTheme]: PaperDesktop['setTheme'];
  [CHANNELS.paperProject]: PaperDesktop['openProject'];
  [CHANNELS.paperReadTimings]: PaperDesktop['readTimings'];
  [CHANNELS.bbExportItems]: BridgeApi['bbExportItems'];
  [CHANNELS.bbWatch]: BridgeApi['bbWatch'];
  [CHANNELS.bbStatus]: BridgeApi['bbStatus'];
  [CHANNELS.bbChat]: BridgeApi['bbChat'];
  [CHANNELS.bbProvider]: BridgeApi['bbProvider'];
  [CHANNELS.bbCapability]: (request: BbCapabilityRequest) => Promise<BbCapabilityResponse | { undoMessage: string }>;
  [CHANNELS.share]: BridgeApi['share'];
  [CHANNELS.nativeOpen]: BridgeApi['openNative'];
  [CHANNELS.nativeAudio]: BridgeApi['sendNativeAudio'];
  [CHANNELS.nativeEnd]: BridgeApi['endNative'];
  [CHANNELS.checkToolSource]: BridgeApi['checkToolSource'];
  [CHANNELS.connectToolSource]: BridgeApi['connectToolSource'];
  [CHANNELS.dictate]: BridgeApi['dictate'];
  [CHANNELS.saveTextFile]: BridgeApi['saveTextFile'];
  [CHANNELS.chooseMaterialFiles]: BridgeApi['chooseMaterialFiles'];
  [CHANNELS.addChatFile]: (file: { name: string; path: string } | { name: string; bytes: ArrayBuffer }) => Promise<ChatFileResult>;
  [CHANNELS.chatFilePicture]: ChatFilesApi['picture'];
  [CHANNELS.saveChatFile]: ChatFilesApi['save'];
  [CHANNELS.openLogsFolder]: BridgeApi['openLogsFolder'];
  [CHANNELS.openSystemAudioSettings]: BridgeApi['openSystemAudioSettings'];
  [CHANNELS.mediaAccess]: BridgeApi['mediaAccess'];
  [CHANNELS.restartBackend]: BridgeApi['restartBackend'];
  [CHANNELS.chooseExportFolder]: BridgeApi['chooseExportFolder'];
  [CHANNELS.showInFinder]: BridgeApi['showInFinder'];
  [CHANNELS.showMaterialFile]: BridgeApi['showMaterialFile'];
  [CHANNELS.chooseMovedFile]: BridgeApi['chooseMovedFile'];
  [CHANNELS.openInObsidian]: BridgeApi['openInObsidian'];
  [CHANNELS.updateGet]: BridgeApi['updateState'];
  [CHANNELS.updateCheck]: BridgeApi['checkForUpdates'];
  [CHANNELS.updatePrepare]: BridgeApi['prepareUpdate'];
  [CHANNELS.updateCancel]: BridgeApi['cancelUpdate'];
  [CHANNELS.updateInstall]: BridgeApi['installUpdate'];
  [CHANNELS.chooseStorageRoot]: BridgeApi['chooseStorageRoot'];
  [CHANNELS.chooseAudioFile]: BridgeApi['chooseAudioFile'];
  [CHANNELS.status]: BridgeApi['getBackendStatus'];
  [CHANNELS.closeQuitsGet]: BridgeApi['getCloseQuits'];
  [CHANNELS.closeQuitsSet]: BridgeApi['setCloseQuits'];
  [CHANNELS.paperShow]: PaperReaderApi['show'];
  [CHANNELS.paperBounds]: PaperReaderApi['bounds'];
  [CHANNELS.paperHide]: PaperReaderApi['hide'];
  [CHANNELS.paperNavigate]: PaperReaderApi['navigate'];
};

type InvokeMethod<C extends keyof InvokeMethods> = NonNullable<InvokeMethods[C]>;

// Electron types transport results as any. Only this app's registered main-process replies
// are trusted here. The channel is fixed by each exposed method and never supplied by the window.
function invoke<C extends keyof InvokeMethods>(
  channel: C, ...args: Parameters<InvokeMethod<C>>
): ReturnType<InvokeMethod<C>>;
function invoke(channel: keyof InvokeMethods, ...args: Array<unknown>): ReturnType<typeof ipcRenderer.invoke> {
  return ipcRenderer.invoke(channel, ...args);
}

function hasFullIntake(api: PreloadNativeIntakeApi): api is NativeIntakeApi {
  return 'importSelection' in api && typeof api.importSelection === 'function'
    && 'imagePreview' in api && typeof api.imagePreview === 'function';
}

const nativeIntake = createPreloadIntakeBoundary({
  getPathForFile: (file) => webUtils.getPathForFile(file),
  invoke: (channel, ...args) => ipcRenderer.invoke(channel, ...args),
  channels: {
    chooseMaterialFiles: CHANNELS.chooseMaterialBatch,
    droppedMaterialFiles: CHANNELS.droppedMaterialFiles,
    validateClipboardImage: CHANNELS.validateClipboardImage,
    importSelection: CHANNELS.importMaterialSelection,
    imagePreview: CHANNELS.materialImagePreview,
  },
});
if (!hasFullIntake(nativeIntake)) { throw new Error('Missing native material intake channels.'); }

// Narrow objects exposed to the renderer. Context isolation is on and node
// integration is off, so this is the entire trusted surface. No token, no port,
// no filesystem, no shell — just the narrow backend request channels and status.

const api: BridgeApi = {
  bbExportItems: (request) => invoke(CHANNELS.bbExportItems, request),
  bbWatch: (id, seen) => invoke(CHANNELS.bbWatch, id, seen),
  onBbChanged: (receive: PaperChatListener) => {
    const listener = (_event: unknown, ...args: Parameters<PaperChatListener>) => receive(...args);
    ipcRenderer.on(CHANNELS.bbChanged, listener);
    return () => ipcRenderer.removeListener(CHANNELS.bbChanged, listener);
  },
  bbStatus: () => invoke(CHANNELS.bbStatus),
  bbChat: (request) => invoke(CHANNELS.bbChat, request),
  bbProvider: (request) => invoke(CHANNELS.bbProvider, request),
  bbCapability: async (request) => {
    const result = await invoke(CHANNELS.bbCapability, request);
    if ('undoMessage' in result) {throw new Error(result.undoMessage);}
    return result;
  },
  share: (item) => invoke(CHANNELS.share, item.kind === 'text'
    ? { kind: 'text', text: item.text } : { kind: item.kind, id: item.id }),
  openNative: (sessionId, sampleRate) => invoke(CHANNELS.nativeOpen, sessionId, sampleRate),
  sendNativeAudio: (sessionId, meta, pcm) => invoke(CHANNELS.nativeAudio, sessionId, meta, pcm),
  endNative: (sessionId, action) => invoke(CHANNELS.nativeEnd, sessionId, action),
  onNativeFailure(listener) {
    const handler = (_event: unknown, failure: Parameters<typeof listener>[0]): void => listener(failure);
    ipcRenderer.on(CHANNELS.nativeFailure, handler);
    return () => ipcRenderer.removeListener(CHANNELS.nativeFailure, handler);
  },
  request<T = unknown>(req: BridgeRequest): Promise<JsonResponse<T>> {
    return ipcRenderer.invoke(CHANNELS.request, req);
  },
  checkToolSource: (kind, source) => invoke(CHANNELS.checkToolSource, kind, source),
  connectToolSource: (id) => invoke(CHANNELS.connectToolSource, id),
  dictate: (wav, language) => invoke(CHANNELS.dictate, wav, language),
  saveTextFile: (file) => invoke(CHANNELS.saveTextFile, { suggested_name: file.suggested_name, text: file.text }),
  chooseMaterialFiles: () => invoke(CHANNELS.chooseMaterialFiles),
  nativeIntake,
  chatFiles: {
    async add(file) {
      const path = webUtils.getPathForFile(file);
      // A pasted picture has no file on disk, so its bytes are sent instead.
      return invoke(CHANNELS.addChatFile, path ? { path, name: file.name }
        : { bytes: await file.arrayBuffer(), name: file.name });
    },
    picture: (id) => invoke(CHANNELS.chatFilePicture, id),
    save: (id) => invoke(CHANNELS.saveChatFile, id),
  },
  openLogsFolder: () => invoke(CHANNELS.openLogsFolder),
  restartBackend: () => invoke(CHANNELS.restartBackend),
  chooseExportFolder: () => invoke(CHANNELS.chooseExportFolder),
  showInFinder: (target) => invoke(CHANNELS.showInFinder, target),
  showMaterialFile: (id) => invoke(CHANNELS.showMaterialFile, id),
  chooseMovedFile: (id) => invoke(CHANNELS.chooseMovedFile, id),
  openInObsidian: (target, options) => invoke(CHANNELS.openInObsidian, target, { restart: options?.restart === true }),
  updateState: () => invoke(CHANNELS.updateGet),
  checkForUpdates: () => invoke(CHANNELS.updateCheck),
  prepareUpdate: () => invoke(CHANNELS.updatePrepare),
  cancelUpdate: () => invoke(CHANNELS.updateCancel),
  installUpdate: () => invoke(CHANNELS.updateInstall),
  onUpdateState(listener: (state: UpdateState) => void): () => void {
    const handler = (_event: unknown, state: UpdateState): void => listener(state);
    ipcRenderer.on(CHANNELS.updateState, handler);
    return () => ipcRenderer.removeListener(CHANNELS.updateState, handler);
  },
  chooseStorageRoot: () => invoke(CHANNELS.chooseStorageRoot),
  chooseAudioFile: () => invoke(CHANNELS.chooseAudioFile),
  droppedMediaFile(file) {
    const path = webUtils.getPathForFile(file);
    // Sandboxed preloads cannot import Node path/url. Metadata is read by the backend.
    return path ? { path, name: file.name } : null;
  },
  getBackendStatus: () => invoke(CHANNELS.status),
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
  getCloseQuits: () => invoke(CHANNELS.closeQuitsGet),
  setCloseQuits: (on) => invoke(CHANNELS.closeQuitsSet, on),
  systemAudioSupported: systemAudioSupported(process.platform, process.getSystemVersion()),
  paperReader: {
    show: (url, bounds) => invoke(CHANNELS.paperShow, url, bounds),
    bounds: (bounds) => invoke(CHANNELS.paperBounds, bounds),
    hide: () => invoke(CHANNELS.paperHide),
    navigate: (action) => invoke(CHANNELS.paperNavigate, action),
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

// Elsewhere these buttons are absent.
if (process.platform === 'darwin') {
  api.openSystemAudioSettings = (pane) => invoke(CHANNELS.openSystemAudioSettings, pane);
  api.mediaAccess = () => invoke(CHANNELS.mediaAccess);
}

contextBridge.exposeInMainWorld('skaz', api);
const paper: PaperDesktop = {
  warmup: () => invoke(CHANNELS.bbWarmup),
  bbPhase: async () => (await invoke(CHANNELS.bbStatus))?.phase ?? 'waiting',
  draft: (key, value) => invoke(CHANNELS.paperDraft, key, value),
  copyText: text => invoke(CHANNELS.paperCopy, text),
  onHidden(change) {
    const handler = (_event: Electron.IpcRendererEvent, hidden: boolean) => change(hidden);
    ipcRenderer.on(CHANNELS.paperHidden, handler);
    return () => ipcRenderer.removeListener(CHANNELS.paperHidden, handler);
  },
  onSession(ready) {
    const changed = () => ready();
    ipcRenderer.on(CHANNELS.paperSession, changed);
    return () => ipcRenderer.removeListener(CHANNELS.paperSession, changed);
  },
  preferences: () => invoke(CHANNELS.paperPreferences),
  setPreference: (key, value) => invoke(CHANNELS.paperSetPreference, key, value),
  setTheme: source => invoke(CHANNELS.paperSetTheme, source),
  openProject: () => invoke(CHANNELS.paperProject),
  timings: (items) => ipcRenderer.send(CHANNELS.paperTimings,items,performance.timeOrigin),
  readTimings: () => invoke(CHANNELS.paperReadTimings),
};
contextBridge.exposeInMainWorld('skazPaper', paper);
