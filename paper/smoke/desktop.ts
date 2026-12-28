import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { _electron } from 'playwright';
import type { ElectronApplication, Page } from 'playwright';
import { installChatBridge } from './chatBridge';

export type Seed='library'|'onboarding'|'chat'|'study'|'reader'|'benchmark';
export const root = resolve('.');
export const python = join(root,'backend','.venv',process.platform==='win32'?'Scripts/python.exe':'bin/python');

export function environment(dir:string) {
  const values:Record<string,string>={};
  for (const key of ['PATH','LC_ALL','LC_CTYPE','LANG','TMPDIR','TMP','TEMP','SystemRoot','COMSPEC',
    'PATHEXT','WINDIR','DISPLAY','WAYLAND_DISPLAY','XDG_RUNTIME_DIR','DBUS_SESSION_BUS_ADDRESS','TERM','USER','LOGNAME',
    'SKAZ_BB_IDLE_STOP_MIN']) {
    const value=process.env[key];
    if(value){values[key]=value;}
  }
  // An installed agent's version probe can bootstrap a whole second installation under HOME.
  if(process.platform!=='win32'){values.PATH=join(dir,'bin')+':/usr/bin:/bin:/usr/sbin:/sbin';}
  return {...values, HOME:dir,USERPROFILE:dir,
    XDG_CONFIG_HOME:join(dir,'.config'),XDG_CACHE_HOME:join(dir,'.cache'),XDG_DATA_HOME:join(dir,'.local','share'),
    SKAZ_PROFILE:'test',SKAZ_OPTIN_SMOKE_USER_DATA:dir,SKAZ_ME_GRAPH_ISOLATED:'1',
    SKAZ_UPDATE_CHECK:'0',SKAZ_ALLOW_ENV_KEYS:'0',SKAZ_ALLOW_MODEL_DOWNLOAD:'0',
    PYTHONPATH:join(root,'backend','src'),BB_TELEMETRY:'false',NO_PROXY:'localhost,127.0.0.1,::1',
  };
}

export async function makeProfile(){
  const dir=await realpath(await mkdtemp(join(tmpdir(),'skaz-paper-')));
  await mkdir(join(dir,'Documents'),{mode:0o700});
  if(process.platform!=='win32'){
    await mkdir(join(dir,'bin'),{mode:0o700});
    await symlink(process.execPath,join(dir,'bin','node'));
  }
  return dir;
}

export async function seedProfile(dir:string,seed:Seed){
  if(seed==='onboarding'){return;}
  const invoke = async (script:string,...args:Array<string>)=>promisify(execFile)(python,[join(root,'paper',script),...args],
    {cwd:root,env:environment(dir),maxBuffer:2**20});
  const args=[join(dir,'data'),join(dir,'Documents','SKAZ')];
  await invoke('smoke/connect.py',dir);
  if(seed==='study') {await invoke('smoke/study_seed.py',...args);}
  if(seed==='chat'||seed==='benchmark'){await invoke('smoke/chat_seed.py',...args);}
  if(seed==='benchmark') {await invoke('perf/library_seed.py',...args);}
  if(seed==='reader'){await invoke('perf/reader_seed.py',...args);}
}

export async function launch(dir:string):Promise<ElectronApplication>{
  return _electron.launch({
    cwd:root, args:['--user-data-dir='+dir, root],env:environment(dir),timeout:45_000,
  });
}
export async function ready(app:ElectronApplication,dir:string,seed:Seed):Promise<Page>{
  const page=await app.firstWindow({timeout:25_000});
  const actual = await app.evaluate(({app,dialog})=>{
    dialog.showOpenDialog=async()=>({canceled:true,filePaths:[]});
    dialog.showSaveDialog=async()=>({canceled:true,filePath:''});
    return [app.getPath('userData'),app.getPath('documents')];
  });
  if(actual[0]!==dir || actual[1]!==join(dir,'Documents')){throw new Error('Unexpected profile paths.');}
  const selector=seed==='onboarding'?'.o50, [role=dialog][aria-label="Getting started"]':'.kb-app[data-ready=true]';
  await page.locator(selector).first().waitFor({state:'visible',timeout:40_000});
  if(seed==='chat') {
    await installChatBridge(app,page);
    await page.reload();
    await page.locator(selector).first().waitFor({state:'visible',timeout:15_000});
  }
  return page;
}

export async function release(dir:string) {
  if(!dir.startsWith(join(await realpath(tmpdir()),'skaz-paper-'))){throw new Error('Unexpected cleanup path');}
  await rm(dir,{recursive:true,force:true,maxRetries:4});
}
