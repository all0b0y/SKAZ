import { app, BrowserWindow, dialog, ipcMain, powerMonitor, powerSaveBlocker, protocol, session, shell, systemPreferences } from 'electron';
import type { Tray } from 'electron';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { mkdirSync, realpathSync } from 'node:fs';
import { migrateLegacyProfile, resolveStorageProfile } from './storageProfile';
import { BackendManager } from './backend';
import { mediaFile, serveMedia } from './mediaProtocol';
import { createBrowserDriver } from './browserDriver';
import { BbRuntime } from './bbRuntime';
import { developmentQuit } from './bb/developmentQuit';
import { bbActivity } from './bb/activity';
import { BbBootstrap } from './bb/bootstrap';
import { createBbBackend } from './bb/backend';
import { invalidateSkazMcpGrants } from './bb/grants';
import { registerIpc } from './ipc';
import { createBbExportTarget } from './bb/exportTarget';
import { startBbFeatures } from './bb/features';
import type { NativeLiveClient } from './nativeLive';
import { CHANNELS } from './channels';
import { isAllowedExternalUrl } from './ipcPolicy';
import { captureStatusLine, hasUnsentAudio, quitWarning } from './captureProtection';
import type { CaptureProtectionState } from './captureProtection';
import { displayMediaGrant, isTrustedMediaCheck, isTrustedMediaRequest } from './permissionPolicy';
import { isTrustedFrame, validateCaptureState } from './ipcSender';
import { QuitController } from './quitController';
import { RendererSaveBarrier } from './rendererSaveBarrier';
import { readDeclinedForever, shouldOfferMoveToApplications, writeDeclinedForever } from './installLocation';
import { registerUpdates } from './updateRuntime';
import { TrayBehavior, trayPrefsStore } from './trayBehavior';
import { registerCloseQuitsIpc, showFirstCloseHint, startTray } from './trayRuntime';
import { PaperReader, registerPaperReaderIpc } from './paperViewRuntime';
import { trayStatus } from './trayStatus';
import { BackgroundJobs } from './backgroundJobs';
import { registerPaperDesktop, recordTimings } from './paperDesktop';
import { setChatTimingSink } from './bb/chatWatch';
import type { BackendStatus } from '../frontend/src/api/bridge';

protocol.registerSchemesAsPrivileged([{
  scheme: 'skaz-media', privileges: { standard: true, secure: true, stream: true },
}]);

// electron-vite injects ELECTRON_RENDERER_URL in dev.
const RENDERER_DEV_URL = app.isPackaged ? undefined : process.env.ELECTRON_RENDERER_URL;
const isDev = Boolean(RENDERER_DEV_URL);

const thisDir =
  typeof __dirname !== 'undefined' ? __dirname : import.meta.dirname;
// dist/main -> repo root
const REPO_ROOT = isDev ? process.cwd() : path.resolve(thisDir, '..', '..');
const PRELOAD = path.join(thisDir, '..', 'preload', 'preload.js');
const RENDERER_HTML = path.join(thisDir, '..', 'renderer', 'index.html');
// Only meaningful unpackaged: a packaged .app takes its icon from the bundle's
// compiled Icon Composer asset, and the repo-relative PNG does not exist inside it.
const APP_ICON = path.join(REPO_ROOT, 'icon', 'icon.png');

// Exact renderer identity for trust checks. Parsed-equality, never prefix match.
const EXPECTED_RENDERER_URL = isDev && RENDERER_DEV_URL ? RENDERER_DEV_URL : pathToFileURL(RENDERER_HTML).href;
const EXPECTED_RENDERER_ORIGIN =
  isDev && RENDERER_DEV_URL ? new URL(RENDERER_DEV_URL).origin : 'file://';

const CSP =
  "default-src 'self'; script-src 'self' 'sha256-Z2/iFzh9VMlVkEOar1f/oSHWwQk3ve1qk/C2WdsC4Xk='; " +
  "style-src 'self' 'unsafe-inline'; " +
  "img-src 'self' data: blob:; media-src 'self' blob: skaz-media:; frame-src https://www.youtube-nocookie.com https://player.vimeo.com https://vk.com https://vkvideo.ru https://rutube.ru; connect-src 'self'; " +
  "font-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

let mainWindow: BrowserWindow | null = null;
const paperReader = new PaperReader(() => mainWindow);
let nativeClient: NativeLiveClient | null = null;
// Module-level so it is never garbage collected: a collected Tray disappears from the menu bar.
let tray: Tray | null = null;
let backgroundJobs: BackgroundJobs | null = null;
// The window was closed into the tray. Tells a hidden window from one that hasn't appeared yet at launch.
let hiddenToTray = false;

// Resolve every persistent path before the backend, singleton or Chromium session
// is constructed. Packaged builds ignore development profile flags/env entirely.
const PROFILE = resolveStorageProfile({
  home: app.getPath('home'), documents: app.getPath('documents'),
  packaged: app.isPackaged, requested: process.env.SKAZ_PROFILE,
});
const smokePath = !app.isPackaged ? process.env.SKAZ_OPTIN_SMOKE_USER_DATA : undefined;
const customPath = app.commandLine.getSwitchValue('user-data-dir');
if (smokePath) {
  if (realpathSync(app.getPath('userData')) !== realpathSync(smokePath)) {
    throw new Error('Smoke profile was not isolated by the launch wrapper.');
  }
  const documents = path.join(smokePath, 'Documents');
  mkdirSync(documents, { recursive:true, mode:0o700 });
  app.setPath('documents', documents);
  app.setPath('sessionData', smokePath);
} else {
  const userData = customPath ? path.resolve(customPath) : PROFILE.userData;
  if (!customPath && PROFILE.name === 'default') { migrateLegacyProfile(app.getPath('home'), userData); }
  const documents = customPath ? path.join(userData, 'Documents') : PROFILE.documents;
  for (const directory of [userData, documents]) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
  }
  app.setPath('userData', userData);
  app.setPath('sessionData', userData);
  app.setPath('documents', documents);
}
app.setAppLogsPath(path.join(app.getPath('userData'), 'logs'));
const crashDirectory = path.join(app.getPath('userData'), 'crashes');
mkdirSync(crashDirectory, { recursive: true, mode: 0o700 });
app.setPath('crashDumps', crashDirectory);
const DATA_DIR = path.join(app.getPath('userData'), 'data');
const bb = new BbRuntime({
  dataDir: path.join(app.getPath('userData'), 'bb'),
  developmentRoot: isDev ? REPO_ROOT : undefined,
  executable: process.execPath,
  runtimeRoot: app.isPackaged ? path.join(process.resourcesPath, 'bb-runtime') : path.join(REPO_ROOT, '.runtime', 'bb'),
  shareLoginsOf: smokePath ? undefined : app.getPath('home'),
  prepareGrants: (dataDir, signal) => bbFeatures?.prepareRuntimeGrants(dataDir, signal,
    () => manager.getStatus().phase === 'ready' ? (manager.getHandle() ?? undefined) : undefined) ?? Promise.resolve(),
});

// Latest capture snapshot reported by the renderer (validated). Consulted on
// close/quit so unsent audio is never dropped without a warning.
let captureState: CaptureProtectionState = { recorderState: 'idle', pending: 0, failed: 0 };

let lastReadyBackendPort: number | undefined;

const manager = new BackendManager({
  repoRoot: REPO_ROOT,
  dataDir: DATA_DIR,
  createBrowserDriver,
  onStatus: (status: BackendStatus) => {
    mainWindow?.webContents.send(CHANNELS.statusEvent, status);
    if(status.phase==='ready') {
      const handle = manager.getHandle();
      if (lastReadyBackendPort !== undefined && handle && handle.port !== lastReadyBackendPort) {
        invalidateSkazMcpGrants(path.join(app.getPath('userData'), 'bb'));
        if (bb.getHandle()) {
          void bb.stop().then(() => bbBootstrap.start()).catch(() => undefined);
        }
      }
      if (handle) { lastReadyBackendPort = handle.port; }
      bbBootstrap.libraryChanged();
      bbBootstrap.start();
      // Prioritize the first foreground read over the background job list.
      // New jobs still trigger an immediate poll from registerIpc.
      setTimeout(() => {
        if (manager.getStatus().phase === 'ready') {void backgroundJobs?.poll();}
      }, 750).unref();
    }
  },
});

let bbFeatures: ReturnType<typeof startBbFeatures> | undefined;
const bbBackend = createBbBackend(manager);
function bbIdleStopMs(): number {
  const minutes = Number(process.env.SKAZ_BB_IDLE_STOP_MIN ?? 15);
  return Number.isFinite(minutes) && minutes > 0 ? minutes * 60_000 : 0;
}
/** Shown to someone who is there: a window left open on an unattended computer does not count. */
function windowOnScreen(): boolean {
  return Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() && !mainWindow.isMinimized())
    && powerMonitor.getSystemIdleTime() * 1000 < bbIdleStopMs();
}
const bbBootstrap = new BbBootstrap({
  idleStopMs: bbIdleStopMs(),
  onScreen: windowOnScreen,
  lazyStart: process.env.SKAZ_BB_LAZY_START === '1',
  stopRuntime: () => bb.stop(),
  onTiming: recordTimings,
  log: message => { process.stderr.write(message + '\n'); },
  onStatus: status => {
    if (status.phase==='ready') {mainWindow?.webContents.send(CHANNELS.paperSession);}
  },
  startRuntime: async () => {
    const handle = await bb.start();
    // Hermes can have moved to the user's own installation just now. Reading the accounts gives it
    // the keys saved in SKAZ.
    void bbBackend.request('GET', '/kb/accounts').catch(() => undefined);
    return handle;
  },
  currentRuntime: () => bb.getHandle(),
  readLibrary: async (signal) => manager.getHandle() ? bbBackend.request('GET', '/kb/library', undefined, signal) : undefined,
  documentsPath: app.getPath('documents'),
  pluginPath: app.isPackaged ? path.join(process.resourcesPath, 'skaz-bb-plugin') : path.join(REPO_ROOT, 'integrations', 'bb-plugin-skaz'),
});

// Single authority for close/quit: authorize (warn) before any shutdown, keep
// the backend alive on cancel, and never double-dialog or double-shutdown.
const rendererSave = new RendererSaveBarrier((id) => {
  if (!mainWindow || mainWindow.webContents.isDestroyed()) { throw new Error('Renderer unavailable'); }
  mainWindow.webContents.send(CHANNELS.prepareQuit, id);
});

/** Bring the window back from anywhere: the tray, a minimized state, behind other windows. */
function showMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) { createWindow(); return; }
  hiddenToTray = false;
  if (mainWindow.isMinimized()) { mainWindow.restore(); }
  setWindowVisible(mainWindow, true);
  mainWindow.focus();
}

function hideMainWindowToTray(): void {
  const win = mainWindow;
  if (!win || win.isDestroyed()) { return; }
  hiddenToTray = true;
  // Hiding a full screen window on macOS leaves its empty black Space behind: leave full screen first.
  if (win.isFullScreen()) {
    win.once('leave-full-screen', () => { if (hiddenToTray && !win.isDestroyed()) { setWindowVisible(win, false); } });
    win.setFullScreen(false);
  } else {
    setWindowVisible(win, false);
  }
}

/** Open SKAZ, from the tray or the hint: during a shutdown it counts as a launch, like a Dock click. */
function openFromTray(): void {
  if (quitController.onLaunchRequest()) { return; }
  showMainWindow();
  app.focus({ steal: true }); // the user asked for it in the tray: it must not open behind other apps
}

const trayBehavior = new TrayBehavior({
  prefs: trayPrefsStore(app.getPath('userData')),
  trayAvailable: () => tray !== null,
  hide: hideMainWindowToTray,
  showHint: () => showFirstCloseHint(openFromTray),
  defer: (run) => { setTimeout(run, 300); },
});

const quitController = new QuitController({
  saveBeforeQuit: () => mainWindow ? rendererSave.request() : Promise.resolve(!hasUnsentAudio(captureState)),
  hasUnsentAudio: () => hasUnsentAudio(captureState),
  confirmDiscard: () => {
    // Each situation in its own words: still saving, couldn't save, or the end unconfirmed.
    const warning = quitWarning(captureState);
    const options: Electron.MessageBoxSyncOptions = {
      type: 'warning',
      buttons: warning.buttons,
      defaultId: 0,
      cancelId: 0,
      noLink: true,
      message: warning.message,
      detail: warning.detail,
    };
    // Never a sheet on a hidden window: it would block this process with nothing on the screen.
    const choice = mainWindow?.isVisible() ? dialog.showMessageBoxSync(mainWindow, options) : dialog.showMessageBoxSync(options);
    return choice === 1;
  },
  stopBackend: async () => {
    const cleanup = await Promise.allSettled([bbFeatures?.close()]);
    const outcomes = await Promise.allSettled([bbBootstrap.stop(), bb.stop()]);
    outcomes.push(...await Promise.allSettled([manager.stop()]), ...cleanup);
    for (const outcome of outcomes) {
      if (outcome.status === 'rejected') { throw outcome.reason; }
    }
  },
  quit: () => app.quit(),
  hideWindow: () => { if (mainWindow && !mainWindow.isDestroyed()) { setWindowVisible(mainWindow, false); } },
  showWindow: () => { if (mainWindow && !mainWindow.isDestroyed()) { showMainWindow(); } },
  relaunch: () => app.relaunch(),
  closeToTray: () => trayBehavior.onWindowClose(),
  onShutdownError: (err) => {
    process.stderr.write(`[main] service shutdown failed; quitting anyway: ${err instanceof Error ? err.message : String(err)}\n`);
  },
});

function isFromMainWindow(wc: Electron.WebContents | null): boolean {
  return wc !== null && mainWindow !== null && wc === mainWindow.webContents;
}

function hardenSession(): void {
  protocol.handle('skaz-media', (request) => serveMedia(request, (id) => mediaFile(manager.getHandle(), id)));
  // YouTube requires the desktop app's bundle identifier as referrer for a file:// parent.
  session.defaultSession.webRequest.onBeforeSendHeaders(
    { urls: ['https://www.youtube-nocookie.com/embed/*'] },
    ({ resourceType, requestHeaders }, callback) => {
      if (resourceType === 'subFrame' && !requestHeaders.Referer) {
        requestHeaders.Referer = 'https://com.all0b0y.skaz/';
      }
      callback({ requestHeaders });
    },
  );
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    // Keep the source player's own CSP intact, including its frame-ancestors policy.
    if (details.url.startsWith('https://') && details.resourceType !== 'mainFrame') {
      callback({});
      return;
    }
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        'Content-Security-Policy': [CSP],
      },
    });
  });

  // Microphone is core to the app; every other permission is denied. Media is
  // granted only for audio-only requests from the main frame of our own trusted
  // renderer (exact URL/origin); camera and screen pictures can never be granted.
  // System audio comes through getDisplayMedia, whose only grant is loopback
  // audio (displayMediaGrant). The authoritative grant is the request handler.
  session.defaultSession.setPermissionRequestHandler((wc, permission, callback, details) => {
    const d = details as { requestingUrl?: string; mediaTypes?: Array<string>; isMainFrame?: boolean };
    const granted = isTrustedMediaRequest(
      {
        permission,
        fromTrustedWebContents: isFromMainWindow(wc) && d.isMainFrame !== false,
        requestingUrl: d.requestingUrl,
        mediaTypes: d.mediaTypes,
      },
      EXPECTED_RENDERER_URL,
    );
    callback(granted);
  });
  session.defaultSession.setPermissionCheckHandler((wc, permission, requestingOrigin, details) => {
    const d = (details ?? {}) as { isMainFrame?: boolean; mediaType?: string };
    return isTrustedMediaCheck(
      {
        permission,
        fromTrustedWebContents: isFromMainWindow(wc),
        requestingOrigin,
        isMainFrame: d.isMainFrame,
        mediaType: d.mediaType,
      },
      EXPECTED_RENDERER_ORIGIN,
    );
  });
  session.defaultSession.setDisplayMediaRequestHandler((request, callback) => {
    const frame = request.frame;
    const grant = displayMediaGrant(
      {
        fromTrustedFrame: frame !== null && frame.parent === null && mainWindow !== null
          && frame === mainWindow.webContents.mainFrame,
        securityOrigin: request.securityOrigin,
        audioRequested: request.audioRequested,
        videoRequested: request.videoRequested,
      },
      EXPECTED_RENDERER_ORIGIN,
    );
    // An empty callback denies: the renderer's getDisplayMedia rejects.
    callback(grant ?? {});
  });
}

function syncWindowVisibility(win: BrowserWindow): void {
  if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
    const hidden = win.isMinimized() || !win.isVisible();
    win.webContents.send(CHANNELS.paperHidden, hidden);
    // The idle time starts when the window goes away, not at the last message.
    if (hidden) { bbActivity.touch('hidden'); } else { bbBootstrap.wake(); }
  }
}

// macOS can suppress show/hide notifications when the entire desktop is
// occluded. Query the actual native state after our own transitions too.
function setWindowVisible(win: BrowserWindow, visible: boolean): void {
  if (visible) {win.show();} else {win.hide();}
  syncWindowVisibility(win);
}

function reportVisibility(win: BrowserWindow): void {
  const send = () => syncWindowVisibility(win);
  win.on('show', send);
  win.on('hide', send);
  win.on('minimize', send);
  win.on('restore', send);
  win.webContents.on('did-finish-load', send);
}

/** Tell the page whether its window is in full screen (no traffic lights then), now and on every change. */
function reportFullScreen(win: BrowserWindow): void {
  const send = (): void => { if (!win.webContents.isDestroyed()) { win.webContents.send(CHANNELS.fullScreen, win.isFullScreen()); } };
  win.on('enter-full-screen', send);
  win.on('leave-full-screen', send);
  win.webContents.on('did-finish-load', send);
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 960,
    minHeight: 640,
    icon: app.isPackaged ? undefined : APP_ICON,
    backgroundColor: process.platform === 'linux' ? '#f4f0e8' : '#00000000',
    ...(process.platform === 'darwin' && { vibrancy: 'sidebar' as const, visualEffectState: 'active' as const }),
    ...(process.platform === 'win32' && { backgroundMaterial: 'acrylic' as const }),
    show: false,
    // The window buttons sit on the sidebar card, in the same place when it is folded to icons.
    ...(process.platform === 'darwin' && { titleBarStyle: 'hiddenInset' as const, trafficLightPosition: { x: 18, y: 22 } }),
    webPreferences: {
      preload: PRELOAD,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      spellcheck: false,
    },
  });

  mainWindow.once('ready-to-show', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {setWindowVisible(mainWindow, true);}
  });
  reportFullScreen(mainWindow);
  reportVisibility(mainWindow);

  // Block navigation away from the app and any new windows. Only hand safe
  // http/https links to the OS browser; never local/custom schemes from content.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isAllowedExternalUrl(url)) { void shell.openExternal(url); }
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (url !== EXPECTED_RENDERER_URL) { event.preventDefault(); }
  });

  if (isDev && RENDERER_DEV_URL) {
    void mainWindow.loadURL(RENDERER_DEV_URL);
  } else {
    void mainWindow.loadFile(RENDERER_HTML);
  }

  // One authority for closing: by default the quit controller only hides the window into the tray; when
  // closing quits, the same single dialog guards unsent audio, and the backend is only stopped after the user
  // authorizes the quit.
  mainWindow.on('close', (event) => {
    if (quitController.onWindowClose()) { event.preventDefault(); }
  });
  mainWindow.on('show', () => { hiddenToTray = false; }); // whoever showed it (e.g. the update notification)
  mainWindow.on('session-end', () => trayBehavior.onSessionEnd());

  mainWindow.webContents.on('render-process-gone', () => { nativeClient?.abort(); rendererSave.disconnected(); });
  mainWindow.on('closed', () => {
    paperReader.destroy();
    rendererSave.disconnected();
    nativeClient?.abort();
    mainWindow = null;
  });
}

/**
 * A copy started from the DMG or Downloads is a second SKAZ in Launchpad and
 * Spotlight. Offer to move it into /Applications before anything else runs;
 * on success Electron relaunches the moved copy and this process exits.
 */
function offerMoveToApplications(): boolean {
  const userData = app.getPath('userData');
  if (!shouldOfferMoveToApplications({
    platform: process.platform,
    isPackaged: app.isPackaged,
    // A macOS-only API: elsewhere it does not exist (and nothing is offered there).
    isInApplicationsFolder: process.platform === 'darwin' && app.isInApplicationsFolder(),
    declinedForever: readDeclinedForever(userData),
    customUserData: app.commandLine.hasSwitch('user-data-dir'),
  })) { return false; }
  const choice = dialog.showMessageBoxSync({
    type: 'question',
    message: 'Move SKAZ to the Applications folder?',
    detail: 'SKAZ is running from outside Applications, so macOS may show it twice in Launchpad. '
      + 'Moving it keeps a single SKAZ.',
    buttons: ['Move to Applications', 'Not Now', "Don't Ask Again"],
    defaultId: 0,
    cancelId: 1,
  });
  if (choice === 2) { writeDeclinedForever(userData); }
  if (choice !== 0) { return false; }
  try {
    return app.moveToApplicationsFolder();
  } catch (error) {
    dialog.showErrorBox('Could not move SKAZ', error instanceof Error ? error.message : String(error));
    return false;
  }
}

// One SKAZ at a time: a second launch focuses the existing window instead of
// starting a second app and a second backend on the same data.
const ownsInstance = app.requestSingleInstanceLock();
if (!ownsInstance) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (quitController.onLaunchRequest()) { return; } // shutting down: relaunch once this process has exited
    if (!mainWindow) { return; }
    showMainWindow();
  });
}

function startDesktop(): void {
  if (!ownsInstance || offerMoveToApplications()) { return; }
  hardenSession();
  // The renderer reads the current phase in addition to listening for updates.
  manager.start().catch((error: unknown) => {
    process.stderr.write(`[main] backend failed to start: ${error instanceof Error ? error.message : String(error)}\n`);
  });
  if (process.platform === 'darwin' && !app.isPackaged) { app.dock?.setIcon(APP_ICON); }
  // macOS gates microphone access at the OS level, on top of Chromium's own
  // permission handler. Without this call TCC never shows its dialog, the
  // renderer's getUserMedia fails, and device labels stay empty so the picker
  // can only show "Microphone 1". Asking while already granted is a no-op.
  if (process.platform === 'darwin' && !smokePath) {
    systemPreferences.askForMediaAccess('microphone').catch((error: unknown) => {
      process.stderr.write(`[main] microphone access request failed: ${error instanceof Error ? error.message : String(error)}\n`);
    });
  }
  const exportTarget = createBbExportTarget();
  nativeClient = registerIpc(manager, () => mainWindow?.webContents.id ?? null, (failure) => {
    if (mainWindow && !mainWindow.webContents.isDestroyed()) {
      mainWindow.webContents.send(CHANNELS.nativeFailure, failure);
    }
  }, (chosen) => exportTarget.remember(chosen), route=>{
    if (route==='/kb/library' || route==='/kb/library/retry') {bbBootstrap.libraryChanged();}
    if (route.startsWith('/kb/explore/') || route.startsWith('/kb/maintenance/')) {void backgroundJobs?.poll();}
  });
  setChatTimingSink(recordTimings, recordTimings);
  bbFeatures = startBbFeatures({
    warn: message => manager.getLog().write('WARNING', 'bb', message),
    consumeTarget: (chosen) => exportTarget.consume(chosen),
    bootstrap: bbBootstrap, backend: bbBackend, profileDirectory: app.getPath('userData'),
    invalidate: (chatId, text, changes) => {
      if (mainWindow && !mainWindow.webContents.isDestroyed()) {
        mainWindow.webContents.send(CHANNELS.bbChanged, chatId, text && {...text,receivedAt:Date.now()}, changes);
      }
    },
    onAccountsChanged: async () => {
      if (await bb.hasCodexHomeChanged()) {
        // The account operation itself counts as busy until this callback returns.
        void bbBootstrap.restartRuntime().catch(() => manager.getLog().write('WARNING', 'bb', 'Could not restart the agent runtime.'));
      }
    },
    expectedId: () => mainWindow?.webContents.id ?? null,
  });
  ipcMain.on(CHANNELS.quitPrepared, (event, id: unknown, saved: unknown) => {
    if (!isTrustedFrame({
      senderId: event.sender.id,
      expectedId: mainWindow?.webContents.id ?? null,
      isMainFrame: event.senderFrame?.parent === null,
    })) { return; }
    rendererSave.acknowledge(id, saved);
  });
  const setRecording = registerPaperDesktop(() => mainWindow, Boolean(smokePath || customPath));
  ipcMain.on(CHANNELS.captureState, (event, payload: unknown) => {
    const trusted = isTrustedFrame({
      senderId: event.sender.id,
      expectedId: mainWindow?.webContents.id ?? null,
      isMainFrame: event.senderFrame?.parent === null,
    });
    if (!trusted) { return; }
    const validated = validateCaptureState(payload);
    if (validated) {
      captureState = validated;
      setRecording(validated.recorderState==='recording' || validated.recorderState==='paused');
      trayStatus.set('capture', captureStatusLine(validated));
    }
  });
  // Updates (B20): GitHub Releases at start and daily; the About row reads and drives it.
  registerUpdates(() => mainWindow, (event) => isTrustedFrame({
    senderId: event.sender.id,
    expectedId: mainWindow?.webContents.id ?? null,
    isMainFrame: event.senderFrame?.parent === null,
  }));
  registerCloseQuitsIpc(trayBehavior, (event) => isTrustedFrame({
    senderId: event.sender.id,
    expectedId: mainWindow?.webContents.id ?? null,
    isMainFrame: event.senderFrame?.parent === null,
  }));
  registerPaperReaderIpc(paperReader, (event) => isTrustedFrame({
    senderId: event.sender.id,
    expectedId: mainWindow?.webContents.id ?? null,
    isMainFrame: event.senderFrame?.parent === null,
  }));
  tray = startTray(trayStatus, { open: openFromTray, quit: () => app.quit() });
  // 0.4.0: a running background job (weekly check, Check links, Explore, research) keeps SKAZ from being
  // suspended with the window hidden, and the tray names its kind.
  backgroundJobs = new BackgroundJobs({
    getJson: async (route) => {
      const handle = manager.getHandle();
      if (!handle) { return null; }
      try {
        const res = await fetch(`http://127.0.0.1:${handle.port}${route}`, {
          headers: { Authorization: `Bearer ${handle.token}` }, signal: AbortSignal.timeout(10_000),
        });
        return res.ok ? await res.json() : null;
      } catch {
        return null;
      }
    },
    blocker: { start: () => powerSaveBlocker.start('prevent-app-suspension'), stop: (id) => powerSaveBlocker.stop(id) },
    tray: trayStatus,
    setInterval: (fn, ms) => setInterval(fn, ms),
    clearInterval: (handle) => clearInterval(handle),
  });
  backgroundJobs.start();
  createWindow();

  app.on('activate', () => {
    // A Dock click while the hidden window is still shutting down reaches THIS process on macOS.
    if (quitController.onLaunchRequest()) { return; }
    if (BrowserWindow.getAllWindows().length === 0) { createWindow(); }
    else if (hiddenToTray) { showMainWindow(); } // a Dock click brings the window back from the tray
  });
}
app.on('select-client-certificate', (event, _wc, _url, _list, callback) => {
  event.preventDefault();
  callback();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') { app.quit(); }
});

app.on('before-quit', (event) => {
  if (quitController.onBeforeQuit()) { event.preventDefault(); }
});

if (!app.isPackaged) {
  developmentQuit(process, () => app.quit(), () => bb.onDevelopmentExit());
}

app.on('will-quit', () => {
  backgroundJobs?.stop();
  // Windows would otherwise leave a dead icon in the tray until the pointer passes over it.
  tray?.destroy();
  tray = null;
});

if (app.isReady()) { startDesktop(); }
else { app.once('ready', startDesktop); }
