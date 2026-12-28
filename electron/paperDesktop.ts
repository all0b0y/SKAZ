import { app, clipboard, ipcMain, nativeTheme, safeStorage, shell } from 'electron';
import type { BrowserWindow, IpcMainEvent, IpcMainInvokeEvent } from 'electron';
import { constants } from 'node:fs';
import { appendFile, open, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { paperDrafts } from './paperDrafts';
import { CHANNELS } from './channels';
import { isTrustedFrame } from './ipcSender';
import type { TurnTiming, WorkTiming } from './paperContract';

const counts = /^Q02\.(?:codex|hermes|opencode)\.(?:input|cached|output|window|used|estused|left|estleft|blocks|skills)$/;
const resumed = /^P38\.(?:codex|hermes|opencode)\.cold$/;
const stage = /^(?:P(?:0[1-9]|[12]\d|3[0-8]|31a)|read|write|shell|ready)(?:\.(?:codex|hermes|opencode|claude))?$/;
function turnTiming(metric: string, raw: unknown, ms: number): TurnTiming | undefined {
  if (!metric.startsWith('P36.') || !raw || typeof raw !== 'object' || !('startMs' in raw) ||
    !('doneMs' in raw) || !('queued' in raw)) {return;}
  const {startMs, doneMs, queued} = raw;
  const firstMs = 'firstMs' in raw ? raw.firstMs : undefined;
  if (typeof queued !== 'boolean' || typeof startMs !== 'number' || !Number.isSafeInteger(startMs) || startMs < 0 ||
      typeof doneMs !== 'number' || !Number.isSafeInteger(doneMs) || doneMs < startMs || doneMs > ms ||
      (firstMs !== undefined && (typeof firstMs !== 'number' || !Number.isSafeInteger(firstMs) || firstMs < startMs || firstMs > ms))) {return;}
  return {startMs, firstMs, doneMs, queued};
}
let writing = Promise.resolve();
let queued = 0;

// Never interpolate user-supplied strings, context, URLs, chat or session IDs.
// Keep only the most recent pair of 1 MiB files, private to this local profile.
export function recordTimings(items: unknown, offset=0) {
  if (!Array.isArray(items) || items.length > 64 || queued >= 8) {return;}
  const lines: Array<string> = [];
  const at = Date.now();
  const events: ReadonlyArray<unknown> = items;
  for (const raw of events) {
    if (!raw || typeof raw !== 'object' || !('metric' in raw) || typeof raw.metric !== 'string' || raw.metric.length>24) {continue;}
    if ('count' in raw && counts.test(raw.metric) && typeof raw.count === 'number' && Number.isSafeInteger(raw.count) &&
        raw.count >= 0 && raw.count <= 86_400_000) {
      lines.push(JSON.stringify({at, metric:raw.metric, count:raw.count}));
      continue;
    }
    if (!('ms' in raw) || (!stage.test(raw.metric) && !resumed.test(raw.metric)) ||
        typeof raw.ms !== 'number' || !Number.isFinite(raw.ms) || raw.ms<0 || raw.ms>86_400_000) {continue;}
    const elapsed=raw.ms+((raw.metric==='shell'||raw.metric==='ready') ? offset : 0);
    if (Number.isFinite(elapsed) && elapsed>=0 && elapsed<=86_400_000) {
      const turn = 'turn' in raw ? turnTiming(raw.metric, raw.turn, elapsed) : undefined;
      lines.push(JSON.stringify({at, metric:raw.metric, ms:Math.round(elapsed*100)/100, turn}));
    }
  }
  if (!lines.length) {return;}
  queued++;
  writing = writing.then(async () => {
    const file = join(app.getPath('userData'),'performance.jsonl');
    const size = (await stat(file).catch(()=>null))?.size ?? 0;
    if (size>=1_048_576) {await rename(file,file+'.1');}
    await appendFile(file,lines.join('\n')+'\n',{mode:0o600});
  }).catch(()=>{}).finally(()=>{queued--;});
}

const workStage = /^P(?:0[89]|1[0-5]|3[468])(?:\.(?:codex|hermes|opencode|claude))?$/;
const maxWorkRows = 80;
const maxLogBytes = 64 * 1024;

function workTiming(line: string): WorkTiming | undefined {
  if (!line || line.length > 200) {return;}
  let raw: unknown;
  try {raw = JSON.parse(line);} catch {return;}
  if (!raw || typeof raw !== 'object' || !('at' in raw) || !('metric' in raw) || !('ms' in raw)) {return;}
  const {at, metric, ms} = raw;
  if (typeof metric !== 'string' || !workStage.test(metric)
      || typeof at !== 'number' || !Number.isSafeInteger(at) || at < 0 || at > 8_640_000_000_000_000
      || typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0 || ms > 86_400_000) {return;}
  const turn = 'turn' in raw ? turnTiming(metric, raw.turn, ms) : undefined;
  return {at, metric, ms, ...(turn && {turn})};
}

// A profile may contain partial or foreign lines. Never expose raw log objects,
// filesystem errors or arbitrary renderer-supplied file names across the bridge.
async function readTimings(): Promise<Array<WorkTiming> | null> {
  await writing;
  const file = join(app.getPath('userData'), 'performance.jsonl');
  const rows: Array<WorkTiming> = [];
  try {
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await handle.stat();
      if (!info.isFile()) {return null;}
      const buffer = Buffer.alloc(Math.min(info.size, maxLogBytes));
      const offset = info.size - buffer.length;
      const {bytesRead} = await handle.read(buffer, 0, buffer.length, offset);
      const lines = buffer.toString('utf8', 0, bytesRead).split('\n');
      // A nonzero offset can bisect a line. Ignore that fragment.
      for (let i = lines.length - 1; i >= (offset ? 1 : 0) && rows.length < maxWorkRows; i--) {
        const row = workTiming(lines[i] ?? '');
        if (row) {rows.push(row);}
      }
    } finally {await handle.close();}
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {return [];}
    return null;
  }
  return rows;
}

export function registerPaperDesktop(window:()=>BrowserWindow|null, isolated:boolean) {
  const trusted = (event:IpcMainInvokeEvent | IpcMainEvent) => isTrustedFrame({
    senderId:event.sender.id, expectedId:window()?.webContents.id ?? null,
    isMainFrame:event.senderFrame?.parent===null,
  });
  const file=join(app.getPath('userData'),'recording-on-top');
  let onTop=false;
  let live=false;
  const apply = () => {
    const win=window();
    if (win && !win.isDestroyed() && win.isAlwaysOnTop() !== (onTop && live)) {win.setAlwaysOnTop(onTop && live);}
  };
  const loaded=readFile(file,'utf8').then(value=>{onTop=value==='1';apply();},()=>{});
  const allowLogin=app.isPackaged && !isolated && (process.platform==='darwin'||process.platform==='win32');
  const login=()=>allowLogin && app.getLoginItemSettings().openAtLogin;
  const draft = paperDrafts(app.getPath('userData'), safeStorage);
  ipcMain.handle(CHANNELS.paperDraft, async (event, key: unknown, value: unknown) => {
    if (!trusted(event)) {throw new Error('Invalid sender');}
    try {return await draft(key, value);}
    catch {throw new Error('Unable to open protected draft storage.');}
  });
  ipcMain.handle(CHANNELS.paperCopy,async (event,text:unknown)=>{
    if (!trusted(event) || typeof text!=='string' || text.length>4_194_304) {throw new Error('Invalid copy request.');}
    await clipboard.writeText(text);
  });
  ipcMain.handle(CHANNELS.paperPreferences,async event=>{
    if (!trusted(event)) {throw new Error('Invalid sender');}
    await loaded;
    return {onTop,atLogin:login()};
  });
  ipcMain.handle(CHANNELS.paperSetTheme, (event, source:unknown) => {
    if (!trusted(event) || (source !== 'system' && source !== 'light' && source !== 'dark')) {
      throw new Error('Invalid theme');
    }
    if (nativeTheme.themeSource !== source) { nativeTheme.themeSource = source; }
  });
  ipcMain.handle(CHANNELS.paperSetPreference,async (event, name:unknown, enabled:unknown)=>{
    if (!trusted(event)||typeof enabled!=='boolean') {throw new Error('Invalid preference');}
    if (name==='glass') {
      const win=window();
      if (!win || win.isDestroyed()) {throw new Error('Window unavailable');}
      if (process.platform==='darwin') {win.setVibrancy(enabled?'sidebar':null);}
      if (process.platform==='win32') {win.setBackgroundMaterial(enabled?'acrylic':'none');}
      return enabled;
    }
    await loaded;
    if (name==='atLogin') {
      if (!allowLogin) {throw new Error('Open at login requires the installed app on macOS or Windows.');}
      app.setLoginItemSettings({openAtLogin:enabled});
      return login();
    }
    if (name!=='onTop') {throw new Error('Invalid preference');}
    await writeFile(file,enabled?'1':'0',{mode:0o600});
    onTop=enabled;
    apply();
    return onTop;
  });
  ipcMain.handle(CHANNELS.paperProject, async event=>{
    if (!trusted(event)) {throw new Error('Invalid sender');}
    await shell.openExternal('https://github.com/all0b0y/SKAZ');
  });
  ipcMain.handle(CHANNELS.paperReadTimings, event => {
    if (!trusted(event)) {throw new Error('Invalid sender');}
    return readTimings();
  });
  ipcMain.on(CHANNELS.paperTimings,(event, items:unknown, rendererStart:unknown)=>{
    if (!trusted(event) || !Array.isArray(items) || items.length>64) {return;}
    // Include Electron bootstrap for P01. All other durations are relative to their own action.
    const offset=typeof rendererStart==='number' ? rendererStart-performance.timeOrigin : 0;
    recordTimings(items,offset>=0 ? offset : 0);
  });
  return (recording:boolean) => {live=recording;apply();};
}
