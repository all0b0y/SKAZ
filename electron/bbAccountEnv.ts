import { constants } from 'node:fs';
import { access, lstat, mkdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { hasErrorCode } from './bbRuntimePolicy';

type Agent = 'codex' | 'acp-hermes-agent' | 'acp-opencode';
const agents = { codex:'codex', hermes:'acp-hermes-agent', opencode:'acp-opencode' } as const;

// Match the backend's per-profile CLI adapters. No credentials belong in this environment.
export function providerLoginEnv(profile:string, id:Agent) {
  const data = join(profile,'data');
  const home = join(data,'agents','opencode');
  switch (id) {
    case 'codex': return { CODEX_HOME:join(data,'codex','account','profile') };
    case 'acp-hermes-agent': return {
      HERMES_HOME:join(data,'agents','hermes-home'),
      HERMES_MANAGED_DIR:join(data,'agents','hermes-policy'),
    };
    case 'acp-opencode': return {
      HOME:join(home,'home'), XDG_CONFIG_HOME:join(home,'bb-config'),
      XDG_CACHE_HOME:join(home,'cache'), XDG_DATA_HOME:join(home,'data'),
      XDG_STATE_HOME:join(home,'state'), OPENCODE_CONFIG:join(home,'accounts.json'),
    };
  }
}

const quote = (value:string) => "'" + value.replaceAll("'", String.raw`'\''`) + "'";

function script(profile:string, id:Agent, binary:string) {
  const env = providerLoginEnv(profile,id);
  const lines = ['#!/bin/sh'];
  for (const [name,value] of Object.entries(env)) {
    if (typeof value === 'string') {lines.push('export ' + name + '=' + quote(value));}
  }
  if (id === 'codex') {
    // A running BB host can outlive several account changes. Decide for each new command.
    const key = quote(join(profile,'data','codex','account','key-profile'));
    lines.push('case "$1" in login|logout) ;;', '  *)',
      '    if [ ! -L ' + key + ' ] && [ ! -L ' + key + '/auth.json ] && [ -f ' + key + '/auth.json ]; then',
      '      export CODEX_HOME=' + key, '    fi ;;', 'esac');
  }
  return [...lines, 'exec ' + quote(binary) + ' "$@"', ''].join('\n');
}

async function findTool(searchPath:string, name:string, wrappers:string) {
  for (const dir of searchPath.split(delimiter)) {
    if (!isAbsolute(dir) || dir === wrappers) {continue;}
    const file = join(dir,name);
    try {
      await access(file,constants.X_OK);
      if ((await stat(file)).isFile()) {return file;}
    } catch {continue;}
  }
  return undefined;
}

// The bundled host launches providers by name. Give each its own HOME without changing
// the host's HOME or mixing a browser login with another provider's account files.
export async function prepareAccountTools(profile:string, searchPath:string): Promise<string> {
  const wrappers = join(profile,'bb-provider-tools','accounts');
  await mkdir(wrappers,{recursive:true,mode:0o700});
  const info = await lstat(wrappers);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) {
    throw new Error('The agent launcher directory is not private.');
  }
  for (const [name,id] of Object.entries(agents)) {
    const target = join(wrappers,name);
    const binary = await findTool(searchPath,name,wrappers);
    if (!binary) {await rm(target,{force:true}); continue;}
    const env = providerLoginEnv(profile,id);
    if (env.OPENCODE_CONFIG) {
      await mkdir(dirname(env.OPENCODE_CONFIG),{recursive:true,mode:0o700});
      try {
        await writeFile(env.OPENCODE_CONFIG,'{}',{mode:0o600,flag:'wx'});
      } catch (error) {
        if (!hasErrorCode(error,'EEXIST') || !(await lstat(env.OPENCODE_CONFIG)).isFile()) {
          throw error;
        }
      }
    }
    const tmp = join(wrappers,randomUUID());
    try {
      await writeFile(tmp,script(profile,id,binary),{mode:0o700,flag:'wx'});
      await rename(tmp,target);
    } finally {await rm(tmp,{force:true});}
  }
  return wrappers;
}
