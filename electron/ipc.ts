import { app, BrowserWindow, dialog, ipcMain, ShareMenu, shell, systemPreferences } from 'electron';
import type { IpcMainInvokeEvent } from 'electron';
import { mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { open, realpath, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { chatFileHandlers } from './chatFiles';
import { CHANNELS } from './channels';
import { mediaFile } from './mediaProtocol';
import { NativeLiveClient } from './nativeLive';
import type { NativeAudioMeta, NativeFailure } from '../frontend/src/api/nativeLive';
import type { BackendManager } from './backend';
import { isDigestTag, REQUEST_TIMEOUT_MS, validateBridgeRequest } from './ipcPolicy';
import { isTrustedFrame } from './ipcSender';
import { readRequestFailure } from './requestFailure';
import { toolSources } from './toolSources';
import { kbBridgeHandlers } from './kbBridge';
import { hashBoundedDiskFile } from './nativeIntake041/diskFingerprint';
import { ExportFolders, openInObsidian, resolveTarget } from './libraryActions';
import type { LibraryActionDeps } from './libraryActions';
import { obsidianDeps } from './obsidianHost';
import { mediaAccessOf, privacySettingsUrl } from './systemAudio';
import type { AudioFileChoice, BridgeRequest, HttpMethod, JsonResponse } from '../frontend/src/api/bridge';
import { MATERIAL_EXTENSIONS, SPEECH_EXTENSIONS } from '../frontend/src/api/bridge';

// Registers the request-scoped IPC handlers. Every call is proxied to the
// loopback backend with the per-run bearer token attached here in main, so the
// renderer never sees the token and can only reach the backend. Every handler
// also verifies the message came from the main frame of the expected main
// window before doing anything.

type BackendRequestHeaders = { Authorization: string; 'Content-Type'?: string; 'If-Match'?: string; 'If-None-Match'?: string };

const ALLOWED_METHODS = new Set<HttpMethod>(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);

/** A window-id getter so the guard tracks the current main window lazily. */
type ExpectedWebContentsId = () => number | null;

function buildUrl(port: number, path: string, query?: BridgeRequest['query']): string {
  if (!path.startsWith('/')) {
    throw new Error(`invalid path: ${path}`);
  }
  const url = new URL(`http://127.0.0.1:${port}${path}`);
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined) { url.searchParams.set(key, String(value)); }
    }
  }
  return url.toString();
}

export function registerIpc(
  manager: BackendManager,
  expectedId: ExpectedWebContentsId,
  onNativeFailure?: (failure: NativeFailure) => void,
  onExportSelection?: (path: string | null) => Promise<void>,
  onMutation?: (route: string) => void,
): NativeLiveClient {
  const native = new NativeLiveClient(() => manager.getHandle(), onNativeFailure);
  const senderTrusted = (event: IpcMainInvokeEvent): boolean =>
    isTrustedFrame({
      senderId: event.sender.id,
      expectedId: expectedId(),
      isMainFrame: event.senderFrame?.parent === null,
    });

  async function nativeReply<T>(event: IpcMainInvokeEvent, operation: () => Promise<T>): Promise<JsonResponse<T>> {
    if (!senderTrusted(event)) { return { ok: false, status: 0, detail: 'untrusted sender' }; }
    try {
      return { ok: true, status: 200, data: await operation() };
    } catch {
      return { ok: false, status: 0, detail: 'Native stream operation failed; check saved coverage before retry.' };
    }
  }
  ipcMain.handle(CHANNELS.nativeOpen, (event, id: unknown, rate: number) =>
    nativeReply(event, () => native.open(id, rate)));
  ipcMain.handle(CHANNELS.nativeAudio, (event, id: string, meta: NativeAudioMeta, pcm: ArrayBuffer) =>
    nativeReply(event, () => native.audio(id, meta, pcm)));
  ipcMain.handle(CHANNELS.nativeEnd, (event, id: string, action: 'pause' | 'stop') =>
    nativeReply(event, () => native.end(id, action)));

  ipcMain.handle(CHANNELS.status, (event) => {
    if (!senderTrusted(event)) { return { phase: 'error', detail: 'untrusted sender' }; }
    return manager.getStatus();
  });

  let choosingRoot = false;
  ipcMain.handle(CHANNELS.chooseStorageRoot, async (event): Promise<string | null> => {
    if (!senderTrusted(event) || choosingRoot) { return null; }
    const owner = BrowserWindow.fromWebContents(event.sender);
    if (!owner) { return null; }
    choosingRoot = true;
    try {
      const result = await dialog.showOpenDialog(owner, {
        title: 'Choose where the SKAZ library lives', buttonLabel: 'Choose', defaultPath: app.getPath('documents'),
        properties: ['openDirectory', 'createDirectory'],
      });
      return result.canceled ? null : result.filePaths[0] ?? null;
    } catch {
      throw new Error('Folder chooser unavailable.');
    } finally {
      choosingRoot = false;
    }
  });

  let choosingAudio = false;
  ipcMain.handle(CHANNELS.chooseAudioFile, async (event): Promise<AudioFileChoice | null> => {
    if (!senderTrusted(event) || choosingAudio) { return null; }
    const owner = BrowserWindow.fromWebContents(event.sender);
    if (!owner) { return null; }
    choosingAudio = true;
    try {
      const result = await dialog.showOpenDialog(owner, {
        title: 'Choose an audio or video file',
        defaultPath: app.getPath('downloads'),
        // One file per import: each import is one priced confirmation.
        properties: ['openFile'],
        filters: [{ name: 'Audio and video', extensions: [...SPEECH_EXTENSIONS] }],
      });
      const chosen = result.canceled ? null : result.filePaths[0] ?? null;
      if (!chosen) { return null; }
      // The renderer needs a playable URL only to read the duration from the
      // container metadata; the bytes themselves are never sent through IPC.
      return { path: chosen, name: basename(chosen) };
    } catch {
      throw new Error('The file dialog is unavailable.');
    } finally {
      choosingAudio = false;
    }
  });

  ipcMain.handle(CHANNELS.showMaterialFile, async (event, id: unknown) => {
    if (!senderTrusted(event)) { return false; }
    const file = await mediaFile(manager.getHandle(), id);
    if (!file?.path || file.file_state !== 'found') { return false; }
    shell.showItemInFolder(file.path);
    return true;
  });
  ipcMain.handle(CHANNELS.chooseMovedFile, async (event, id: unknown) => {
    if (!senderTrusted(event) || choosingAudio) { return null; }
    const owner = BrowserWindow.fromWebContents(event.sender);
    if (!owner) { return null; }
    choosingAudio = true;
    try {
      const file = await mediaFile(manager.getHandle(), id);
      if (!file || file.file_state !== 'moved') { return null; }
      const result = await dialog.showOpenDialog(owner, {
        title: 'Find the file', properties: ['openFile'],
        filters: [{ name: 'Audio and video', extensions: [...SPEECH_EXTENSIONS] }],
      });
      return result.canceled ? null : result.filePaths[0] ?? null;
    } finally {
      choosingAudio = false;
    }
  });

  // Knowledge interface (API-B2 §5): dictation clip → POST /kb/dictation with this run's token;
  // chat export through the native save dialog; material files through the native chooser.
  const kb = kbBridgeHandlers({
    handle: () => manager.getHandle(),
    fetch: (input, init) => fetch(input, init),
    showSaveDialog: async (options) => {
      const owner = BrowserWindow.getFocusedWindow();
      return owner ? dialog.showSaveDialog(owner, options) : dialog.showSaveDialog(options);
    },
    showOpenDialog: async (options) => {
      const owner = BrowserWindow.getFocusedWindow();
      const properties = options.properties.filter((property) => property === 'openFile' || property === 'multiSelections');
      const dialogOptions = { ...options, properties };
      return owner ? dialog.showOpenDialog(owner, dialogOptions) : dialog.showOpenDialog(dialogOptions);
    },
    writeTextFile: (path, text) => writeFileSync(path, text, { encoding: 'utf8' }),
    fileSize: async (path) => {
      try { const st = await stat(path); return st.isFile() ? st.size : null; } catch { return null; }
    },
    realPath: async (path) => {
      try { return await realpath(path); } catch { return null; }
    },
    readHeader: async (path, maxBytes) => {
      let fh: Awaited<ReturnType<typeof open>> | null = null;
      try {
        fh = await open(path, 'r');
        const buf = Buffer.allocUnsafe(maxBytes);
        const { bytesRead } = await fh.read(buf, 0, maxBytes, 0);
        return new Uint8Array(buf.buffer, buf.byteOffset, bytesRead);
      } catch {
        return null;
      } finally {
        if (fh !== null) { await fh.close().catch(() => undefined); }
      }
    },
    hashBoundedFile: hashBoundedDiskFile,
    documentsDir: app.getPath('documents'),
    downloadsDir: app.getPath('downloads'),
    skazDataDir: manager.getDataDir(),
    materialExtensions: MATERIAL_EXTENSIONS,
  });
  ipcMain.handle(CHANNELS.dictate, (event, wav: unknown, language: unknown) => {
    if (!senderTrusted(event)) { return { ok: false, status: 0, detail: 'untrusted sender' }; }
    return kb.dictate(wav, language);
  });
  ipcMain.handle(CHANNELS.saveTextFile, (event, file: unknown) => {
    if (!senderTrusted(event)) { return { saved: false }; }
    return kb.saveTextFile(file);
  });
  ipcMain.handle(CHANNELS.chooseMaterialFiles, (event) => {
    if (!senderTrusted(event)) { return []; }
    return kb.chooseMaterialFiles();
  });
  ipcMain.handle(CHANNELS.chooseMaterialBatch, (event) => {
    if (!senderTrusted(event)) { return { accepted: [], rejected: [] }; }
    return kb.chooseMaterialBatch();
  });
  ipcMain.handle(CHANNELS.droppedMaterialFiles, (event, rawPaths: unknown) => {
    if (!senderTrusted(event)) { return { accepted: [], rejected: [] }; }
    return kb.droppedMaterialFiles(rawPaths);
  });
  ipcMain.handle(CHANNELS.validateClipboardImage, (event, payload: unknown) => {
    if (!senderTrusted(event)) { return { ok: false, reason: 'untrusted sender' }; }
    return kb.validateClipboardImage(payload);
  });
  ipcMain.handle(CHANNELS.importMaterialSelection, (event, request: unknown) => {
    if (!senderTrusted(event)) { return { ok: false, status: 0, detail: 'untrusted sender' }; }
    return kb.importSelection(request);
  });
  ipcMain.handle(CHANNELS.materialImagePreview, (event, selectionId: unknown) => {
    if (!senderTrusted(event)) { return { ok: false, status: 0, detail: 'untrusted sender' }; }
    return kb.imagePreview(selectionId);
  });

  const chatFiles = chatFileHandlers({ handle: () => manager.getHandle(), fetch: (input, init) => fetch(input, init) });
  ipcMain.handle(CHANNELS.addChatFile, (event, request: unknown) =>
    senderTrusted(event) ? chatFiles.add(request) : { ok: false, detail: 'untrusted sender' });
  ipcMain.handle(CHANNELS.chatFilePicture, (event, id: unknown) => senderTrusted(event) ? chatFiles.picture(id) : null);
  ipcMain.handle(CHANNELS.saveChatFile, (event, id: unknown) =>
    senderTrusted(event) ? chatFiles.save(id) : { ok: false, detail: 'untrusted sender' });

  // Library file actions (B20): the renderer names a target, main finds and checks the path.
  const exportFolders = new ExportFolders({
    read: () => { try { return readFileSync(join(app.getPath('userData'), 'export-folders.json'), 'utf8'); } catch { return null; } },
    write: (text) => writeFileSync(join(app.getPath('userData'), 'export-folders.json'), text, { encoding: 'utf8', mode: 0o600 }),
  });
  const actionDeps: LibraryActionDeps = {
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
    realPath: (p) => { try { return realpathSync(p); } catch { return null; } },
    isDirectory: (p) => { try { return statSync(p).isDirectory(); } catch { return false; } },
    isFile: (p) => { try { return statSync(p).isFile(); } catch { return false; } },
  };
  let choosingExport = false;
  ipcMain.handle(CHANNELS.share, async (event, item: unknown) => {
    const owner = BrowserWindow.fromWebContents(event.sender);
    if (!senderTrusted(event) || !owner || !item || typeof item !== 'object') { return 'failed'; }
    if (process.platform !== 'darwin') { return 'unavailable'; }
    try {
      if ('kind' in item && item.kind === 'text' && 'text' in item && typeof item.text === 'string'
          && item.text.trim() && Buffer.byteLength(item.text, 'utf8') <= 8 * 1024 * 1024) {
        new ShareMenu({ texts: [item.text] }).popup({ window: owner });
        return 'opened';
      }
      if (!('kind' in item) || (item.kind !== 'material' && item.kind !== 'page')) { return 'failed'; }
      const target = await resolveTarget(item, actionDeps, exportFolders);
      if (!target || target.directory || owner.isDestroyed()) { return 'failed'; }
      new ShareMenu({ filePaths: [target.path] }).popup({ window: owner });
      return 'opened';
    } catch { return 'failed'; }
  });
  ipcMain.handle(CHANNELS.chooseExportFolder, async (event): Promise<string | null> => {
    if (!senderTrusted(event) || choosingExport) { return null; }
    const owner = BrowserWindow.fromWebContents(event.sender);
    if (!owner) { return null; }
    choosingExport = true;
    try {
      const result = await dialog.showOpenDialog(owner, {
        title: 'Choose a folder for the export', buttonLabel: 'Export here', defaultPath: app.getPath('documents'),
        properties: ['openDirectory', 'createDirectory'],
      });
      const chosen = result.canceled ? null : result.filePaths[0] ?? null;
      await onExportSelection?.(chosen);
      if (chosen) { exportFolders.remember(chosen); }
      return chosen;
    } catch {
      return null;
    } finally {
      choosingExport = false;
    }
  });
  ipcMain.handle(CHANNELS.showInFinder, async (event, target: unknown) => {
    if (!senderTrusted(event)) { return false; }
    const resolved = await resolveTarget(target, actionDeps, exportFolders);
    if (!resolved) { return false; }
    if (resolved.directory) { return (await shell.openPath(resolved.path)) === ''; }
    shell.showItemInFolder(resolved.path);
    return true;
  });

  ipcMain.handle(CHANNELS.openInObsidian, async (event, target: unknown, options: unknown) => {
    if (!senderTrusted(event)) { return { ok: false, reason: 'unavailable' }; }
    const restart = options !== null && typeof options === 'object' && 'restart' in options && options.restart === true;
    return openInObsidian(target, { ...actionDeps, ...obsidianDeps() }, exportFolders, { restart });
  });

  // Fixed destinations only: the renderer names a pane, main picks the System Settings URL.
  ipcMain.handle(CHANNELS.openSystemAudioSettings, async (event, pane: unknown) => {
    if (!senderTrusted(event)) { return false; }
    const url = privacySettingsUrl(process.platform, pane);
    if (!url) { return false; }
    await shell.openExternal(url);
    return true;
  });

  // Read-only privacy state for Settings → Sound; never asks for anything.
  ipcMain.handle(CHANNELS.mediaAccess, (event) => {
    if (!senderTrusted(event)) { return mediaAccessOf('untrusted', () => 'unknown'); }
    return mediaAccessOf(process.platform, (kind) => systemPreferences.getMediaAccessStatus(kind));
  });

  ipcMain.handle(CHANNELS.openLogsFolder, async (event) => {
    if (!senderTrusted(event)) { return false; }
    const log = manager.getLog();
    mkdirSync(log.directory, { recursive: true });
    await shell.openPath(log.directory);
    return true;
  });

  // Try again after a failed start; the manager refuses unless the last start failed.
  ipcMain.handle(CHANNELS.restartBackend, (event) => {
    if (!senderTrusted(event)) { return false; }
    return manager.restart();
  });

  const tools = toolSources((path, body) => request({ method: 'POST', path, body }));
  function toolConsent(event: IpcMainInvokeEvent) {
    if (!senderTrusted(event)) { return null; }
    const owner = BrowserWindow.fromWebContents(event.sender);
    if (!owner) { return null; }
    return {
      owner: event.sender.id,
      async chooseSkill() {
        const result = await dialog.showOpenDialog(owner, {
          title: 'Choose SKILL.md', properties: ['openFile'], filters: [{ name: 'Markdown', extensions: ['md'] }],
        });
        return !result.canceled && !owner.isDestroyed() && senderTrusted(event) ? result.filePaths[0] ?? null : null;
      },
      async confirm(message: string, detail: string, action: string) {
        const result = await dialog.showMessageBox(owner, {
          type: 'question', message, detail, buttons: ['Cancel', action], defaultId: 0, cancelId: 0,
        });
        return result.response === 1 && !owner.isDestroyed() && senderTrusted(event);
      },
    };
  }
  ipcMain.handle(CHANNELS.checkToolSource, (event, kind: unknown, source: unknown) => {
    const consent = toolConsent(event);
    return consent ? tools.check(consent, kind, source) : { ok: false, status: 0, detail: 'untrusted sender' };
  });
  ipcMain.handle(CHANNELS.connectToolSource, (event, checkId: unknown) => {
    const consent = toolConsent(event);
    return consent ? tools.connect(consent, checkId) : { ok: false, status: 0, detail: 'untrusted sender' };
  });

  ipcMain.handle(CHANNELS.request, async (event, req: BridgeRequest): Promise<JsonResponse<unknown>> => {
    if (!senderTrusted(event)) { return { ok: false, status: 0, detail: 'untrusted sender' }; }
    if (!ALLOWED_METHODS.has(req.method)) {
      return { ok: false, status: 0, detail: `method not allowed: ${req.method}` };
    }
    const policyError = validateBridgeRequest(req);
    if (policyError) { return { ok: false, status: 0, detail: policyError }; }
    return request(req);
  });

  async function request(req: BridgeRequest): Promise<JsonResponse<unknown>> {
    const handle = manager.getHandle();
    if (!handle) { return { ok: false, status: 0, detail: 'backend not ready' }; }
    try {
      const url = buildUrl(handle.port, req.path, req.query);
      const hasBody = req.body !== undefined && req.method !== 'GET';
      const headers: BackendRequestHeaders = { Authorization: `Bearer ${handle.token}` };
      if (hasBody) { headers['Content-Type'] = 'application/json'; }
      if (req.deckTag !== undefined) { headers['If-Match'] = req.deckTag; }
      if (req.graphTag !== undefined) { headers['If-None-Match'] = req.graphTag; }
      const res = await fetch(url, {
        method: req.method,
        headers,
        body: hasBody ? JSON.stringify(req.body) : undefined,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      const graphTag = req.method === 'GET' && req.path === '/kb/graph' ? res.headers.get('ETag') : null;
      if (res.status === 304 && isDigestTag(graphTag) && graphTag === req.graphTag) {
        return { ok: true, status: 304, data: null, graphTag };
      }
      if (!res.ok) { return { ok: false, status: res.status, ...(await readRequestFailure(res)) }; }
      const text = await res.text();
      const data = text.length > 0 ? (JSON.parse(text) as unknown) : null;
      if (req.method !== 'GET') {onMutation?.(req.path);}
      if (isDigestTag(graphTag)) { return { ok: true, status: res.status, data, graphTag }; }
      if (req.path === '/kb/study/decks/preview') {
        const deckTag = res.headers.get('ETag');
        if (isDigestTag(deckTag)) { return { ok: true, status: res.status, data, deckTag }; }
      } else if (req.path === '/kb/study/decks' && req.method === 'POST') {
        const deckPageId = /^\/kb\/study\/decks\/(pg-[0-9a-f]{12})$/.exec(res.headers.get('Location') ?? '')?.[1];
        if (deckPageId) { return { ok: true, status: res.status, data, deckPageId }; }
      }
      return { ok: true, status: res.status, data };
    } catch (error) {
      return { ok: false, status: 0, detail: error instanceof Error ? error.message : String(error) };
    }
  }

  return native;
}
