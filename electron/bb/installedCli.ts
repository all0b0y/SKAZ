import { constants, lstatSync, readFileSync } from 'node:fs';
import { access, mkdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { basename, dirname, isAbsolute, join, normalize, relative, sep } from 'node:path';
import { agentForProvider } from '../../frontend/src/api/bbAccountRoutes';
import type { BbProviderId } from '../../frontend/src/api/bbProviders';

// Discovery must never invoke an installed binary, even for a version check.
// Remember the actual candidate from the runtime's PATH, not a renderer-supplied path.
const programs = new Map<string, string>();
function marker(profile: string, id: BbProviderId) {
  return join(profile,'data','agents','installed-cli', agentForProvider[id]);
}

export function rememberProgram(profile: string, id: BbProviderId, file?: string) {
  const path = marker(profile,id);
  if (file && dirname(file) !== join(profile,'bb-provider-tools','bin')) { programs.set(path,file); }
  else { programs.delete(path); }
}

export function systemProgram(profile: string, id: BbProviderId) {
  return programs.get(marker(profile,id));
}

export function installedCli(profile: string, id: BbProviderId) {
  const file = systemProgram(profile,id);
  if (!file) {return undefined;}
  return approvedProgram(profile,id) === file ? 'allowed' as const : 'blocked' as const;
}

function directories(profile:string) {
  const data = join(profile,'data');
  return [data,join(data,'agents'),join(data,'agents','installed-cli')];
}

function safeDirectory(path:string) {
  const info = lstatSync(path, {throwIfNoEntry:false});
  return info?.isDirectory() && (process.platform === 'win32' || info.uid === process.getuid?.());
}

/** Check each directory before creating its children, including on upgraded profiles. */
export async function prepareAgentDirectory(profile:string, target:string) {
  const path=relative(profile,target);
  if (!isAbsolute(profile) || isAbsolute(path) || path.split(sep).includes('..')) {
    throw new Error('Invalid agent profile path.');
  }
  let directory=profile;
  for (const part of ['', ...path.split(sep).filter(Boolean)]) {
    directory=join(directory,part);
    if (!lstatSync(directory,{throwIfNoEntry:false})) {
      try {await mkdir(directory,{mode:0o700});}
      catch (error) {if (!safeDirectory(directory)) {throw error;}}
    }
    if (!safeDirectory(directory)) {throw new Error('Unsafe agent profile directory.');}
  }
}

function approvedProgram(profile: string, id: BbProviderId) {
  try {
    if (!directories(profile).every(safeDirectory)) {return;}
    const path = marker(profile,id);
    const info = lstatSync(path);
    if (!info.isFile() || info.nlink !== 1 || info.size>8192 || (process.platform!=='win32' && info.uid!==process.getuid?.())) {return;}
    const file=readFileSync(path,'utf8');
    return isAbsolute(file) && !/[\r\n\0]/u.test(file) && normalize(file)===file ? file : undefined;
  } catch {return undefined;}
}

/** Private tools can link to vendor files under the same installation directory.
 * A confirmed system binary keeps its exact path even if the shell PATH changes. */
export async function locateProgram(profile:string, id:BbProviderId, bin:string, search: Array<string> = []) {
  const name=agentForProvider[id];
  const windows=process.platform==='win32';
  const names = windows ? [name+'.exe',name+'.cmd',...(name==='opencode'?['opencode-cli.exe']:[])] : [name];
  const wrappers=join(profile,'bb-provider-tools','accounts');
  const allowed=approvedProgram(profile,id);
  const candidates=names.map(candidate=>join(bin,candidate));
  if (allowed && names.includes(basename(allowed))) {candidates.push(allowed);}
  for (const dir of search) {
    if (isAbsolute(dir) && dir!==bin) {candidates.push(...names.map(candidate=>join(dir,candidate)));}
  }
  for (const file of candidates) {
    const dir=dirname(file);
    if ((windows ? dir.toLowerCase()===wrappers.toLowerCase() : dir===wrappers) || /[\r\n\0]/u.test(file)) {continue;}
    try {
      if (dir===bin && (!safeDirectory(bin) || !safeDirectory(dirname(bin))
          || !(await realpath(file)).startsWith(await realpath(dirname(bin))+sep))) {continue;}
      if (!windows) {await access(file,constants.X_OK);}
      if ((await stat(file)).isFile()) {return file;}
    } catch {continue;}
  }
  return undefined;
}

export async function allowSystemProgram(profile: string, id: BbProviderId, enabled: boolean) {
  const file = systemProgram(profile,id);
  if (!file) {throw new Error('The installed program changed.');}
  const path = marker(profile,id);
  await prepareAgentDirectory(profile,dirname(path));
  if (!enabled) {await rm(path,{force:true}); return;}
  const pending = path+'.'+randomUUID();
  try {
    await writeFile(pending,file,{mode:0o600,flag:'wx'});
    await rename(pending,path);
  } finally {await rm(pending,{force:true});}
}
