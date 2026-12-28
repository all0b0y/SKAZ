import { execFile, spawn } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { providerLoginEnv } from '../bbAccountEnv';
import { bbProviderToolsPath } from '../bbRuntime';
import { sharedAgents } from '../bbSharedLogins';
import { agentSearchPath } from '../shellPath';
import { commandFor, signedIn } from './deviceSignIn';
import type { SignInTask } from './deviceSignIn';

const run = promisify(execFile);
type Launch = {cwd:string; env:Record<string,string>; signal:AbortSignal};

async function executable(name:string, paths:Array<string>) {
  for (const dir of paths) {
    const file=join(dir, process.platform==='win32' ? name+'.exe' : name);
    try {await access(file,constants.X_OK); if ((await stat(file)).isFile()) {return file;}} catch { /* Check the next installed location. */ }
  }
  throw new Error('Agent is not installed.');
}

function device(file:string,args:Array<string>,options:Launch,receive:SignInTask['receive']) {
  return new Promise<boolean>((resolve,reject)=>{
    const child=spawn(file,args,{...options,stdio:['ignore','pipe','pipe'],windowsHide:true});
    for (const stream of [child.stdout,child.stderr]) {
      stream.setEncoding('utf8');
      stream.on('data',receive);
    }
    child.once('error',reject);
    child.once('close',status=>resolve(status===0));
  });
}

function literal(value:string) {return "'" + value.replaceAll("'", String.raw`'\''`) + "'";}

async function stopLogin(dir: string) {
  // Close the launch race too: a script which has not published its group
  // yet will see this marker (or a removed directory) before exec.
  await writeFile(join(dir, 'cancelled'), '', { mode: 0o600 });
  const group = Number(await readFile(join(dir,'group'),'utf8').catch(() => undefined));
  if (!Number.isSafeInteger(group) || group <= 1 || await readFile(join(dir,'status'),'utf8').catch(() => undefined)) {return;}
  try {
    process.kill(-group,'SIGTERM');
    await delay(250);
    process.kill(-group,'SIGKILL');
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) {throw error;}
  }
}

// Run only the same pinned argv after an explicit fallback click. A private
// completion marker contains an exit status, never the terminal's contents.
async function terminal(file:string,args:Array<string>,options:Launch) {
  if (process.platform==='win32') {
    return new Promise<boolean>((resolve,reject)=>{
      const child=spawn(file,args,{...options,detached:true,windowsHide:false,stdio:'ignore'});
      child.once('error',reject);
      child.once('close',status=>resolve(status===0));
    });
  }
  const {cwd,env,signal}=options;
  const dir=await mkdtemp(join(cwd,'login-'));
  try {
    const script=join(dir,'Sign in.command');
    const result=join(dir,'status');
    const command=['/usr/bin/env','-i',...Object.entries(env).map(([name,value])=>name+'='+value),file,...args];
    // With a tty, give the login its own foreground job (including CLI children).
    // A detached, non-interactive launcher already owns a process group. Never
    // signal the terminal's parent, or use a pid supplied by a login program.
    const group=join(dir,'group');
    const launch=command.map(literal).join(' ');
    const begin = 'echo $$ > '+literal(group)+' && [ -d '+literal(dir)+' ] && [ ! -e '+literal(join(dir,'cancelled'))+' ] || exit 1';
    await writeFile(script,['#!/bin/sh','umask 077','cd '+literal(cwd)+' || exit 1',
      'if [ -t 0 ]; then',
      '  set -m',
      '  /bin/sh -c '+literal(begin+'; exec '+launch),
      'else',
      '  '+begin,
      '  '+launch,
      'fi','echo "$?" > '+literal(result),''].join('\n'),{mode:0o700,flag:'wx'});
    if (process.platform==='darwin') {
      await run('/usr/bin/open',['-a','Terminal',script],{signal,timeout:10_000});
    } else {
      const child=spawn('/usr/bin/x-terminal-emulator',['-e',script],{cwd,signal,stdio:'ignore'});
      await new Promise<void>((resolve,reject)=>{
        child.once('spawn',resolve);
        child.once('error',reject);
      });
    }
    while (!signal.aborted) {
      const status=await readFile(result,'utf8').catch(()=>undefined);
      if (status?.trim()) {return status.trim()==='0';}
      await delay(750,undefined,{signal});
    }
    return false;
  } finally {
    try {
      if (signal.aborted) {await stopLogin(dir);}
    } finally {await rm(dir,{recursive:true,force:true});}
  }
}

export async function signInProcess(task:SignInTask,profile:string,cwd:string) {
  const {id,account,signal,manual,receive,finish}=task;
  if (!isAbsolute(cwd) || !isAbsolute(profile)) {throw new Error('Invalid setup directory.');}
  const [name,...args]=commandFor(id,account);
  const dirs=[bbProviderToolsPath(profile),...(await agentSearchPath()).split(delimiter).filter(isAbsolute)];
  const shared=sharedAgents(profile);
  const own=id==='acp-hermes-agent' ? shared.hermes : id==='acp-opencode' ? shared.opencode : undefined;
  const file=own?.binary ?? await executable(name,dirs);
  const env:Launch['env'] = {PATH:dirs.join(delimiter),TERM:'xterm-256color'};
  for (const [name,value] of Object.entries(providerLoginEnv(profile,id))) {
    if (typeof value === 'string') {env[name]=value;}
  }
  for (const key of ['HOME','LANG','LC_ALL','LC_CTYPE','TMPDIR','SystemRoot','USERPROFILE','LOCALAPPDATA','APPDATA']) {
    const value=process.env[key];
    if (value && !env[key]) {env[key]=value;}
  }
  // Codex requires an existing CODEX_HOME when a custom profile is supplied.
  const home = id === 'codex' ? env.CODEX_HOME : id === 'acp-hermes-agent' ? env.HERMES_HOME : env.HOME;
  if (!home || !isAbsolute(home)) {throw new Error('Agent profile unavailable.');}
  await mkdir(home,{recursive:true,mode:0o700});
  await mkdir(cwd,{recursive:true,mode:0o700});
  signal.throwIfAborted();
  const options={cwd,env,signal};
  const completed=manual ? await terminal(file,args,options) : await device(file,args,options,receive);
  if (!completed || signal.aborted) {finish(false); return;}
  const check=id==='codex' ? ['login','status'] : id==='acp-hermes-agent'
    ? ['auth','list',account === 'nous' ? 'nous' : 'openai-codex'] : ['auth','list','--format','json','--standalone'];
  const {stdout,stderr}=await run(file,check,{...options,timeout:12_000,maxBuffer:256*1024,windowsHide:true});
  finish(signedIn(id,account,id==='codex' ? stdout+'\n'+stderr : stdout));
}
