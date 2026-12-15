import { app, clipboard, ipcMain, shell } from 'electron';
import type { BrowserWindow, IpcMainEvent, IpcMainInvokeEvent } from 'electron';
import { appendFile, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CHANNELS } from './channels';
import { isTrustedFrame } from './ipcSender';

const stage = /^(?:P(?:0[1-9]|[12]\d|3[0-5]|31a)|read|write|shell|ready)(?:\.(?:codex|hermes|opencode|claude))?$/;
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
    if (!raw || typeof raw !== 'object' || !('metric' in raw) || !('ms' in raw) ||
        typeof raw.metric !== 'string' || raw.metric.length>24 || !stage.test(raw.metric) ||
        typeof raw.ms !== 'number' || !Number.isFinite(raw.ms) || raw.ms<0 || raw.ms>86_400_000) {continue;}
    const elapsed=raw.ms+((raw.metric==='shell'||raw.metric==='ready') ? offset : 0);
    if (Number.isFinite(elapsed) && elapsed>=0 && elapsed<=86_400_000) {
      lines.push(JSON.stringify({at, metric:raw.metric, ms:Math.round(elapsed*100)/100}));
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
  ipcMain.handle(CHANNELS.paperCopy,async (event,text:unknown)=>{
    if (!trusted(event) || typeof text!=='string' || text.length>4_194_304) {throw new Error('Invalid copy request.');}
    await clipboard.writeText(text);
  });
  ipcMain.handle(CHANNELS.paperPreferences,async event=>{
    if (!trusted(event)) {throw new Error('Invalid sender');}
    await loaded;
    return {onTop,atLogin:login()};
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
  ipcMain.on(CHANNELS.paperTimings,(event, items:unknown, rendererStart:unknown)=>{
    if (!trusted(event) || !Array.isArray(items) || items.length>64) {return;}
    // Include Electron bootstrap for P01. All other durations are relative to their own action.
    const offset=typeof rendererStart==='number' ? rendererStart-performance.timeOrigin : 0;
    recordTimings(items,offset>=0 ? offset : 0);
  });
  return (recording:boolean) => {live=recording;apply();};
}
