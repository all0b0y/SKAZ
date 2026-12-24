import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, lstat, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { record } from './bb/capabilityValues';
import { hasErrorCode } from './bbRuntimePolicy';
import { openCodeEnv, prepareOpenCodeService } from './bbOpenCodeService';
import { HERMES_COMPRESSION, sharedAgents } from './bbSharedLogins';
export { stopOpenCodeService } from './bbOpenCodeService';

type Agent = 'codex' | 'acp-hermes-agent' | 'acp-opencode';
const agents = { codex:'codex', hermes:'acp-hermes-agent', opencode:'acp-opencode' } as const;

// Match the backend's per-profile CLI adapters. No credentials belong in this environment.
export function providerLoginEnv(profile:string, id:Agent): NodeJS.ProcessEnv {
  const data = join(profile,'data');
  switch (id) {
    case 'codex': return { CODEX_HOME:join(data,'codex','account','profile') };
    case 'acp-hermes-agent': return {
      HERMES_HOME:sharedAgents(profile).hermes?.path ?? join(data,'agents','hermes-home'),
      HERMES_MANAGED_DIR:join(data,'agents','hermes-policy'),
    };
    case 'acp-opencode': return openCodeEnv(profile);
  }
}

const quote = (value:string) => "'" + value.replaceAll("'", String.raw`'\''`) + "'";
const cmdSet = (name:string, value:string) => {
  const escaped = value
    .replaceAll('^', '^^')
    .replaceAll('%', '%%')
    .replaceAll('&', '^&')
    .replaceAll('|', '^|')
    .replaceAll('<', '^<')
    .replaceAll('>', '^>')
    .replaceAll('(', '^(')
    .replaceAll(')', '^)')
    .replaceAll('"', '^"');
  return `set ${name}=${escaped}`;
};
const cmdQuote = (value:string) => `"${value.replaceAll('"', String.raw`\"`)}"`;

// BB checks auth.json in its own process before spawning the CLI. Its health check
// must see the same SKAZ account as a new command, even without a shell profile.
export async function codexHostHome(profile:string):Promise<string> {
  const home = providerLoginEnv(profile,'codex').CODEX_HOME;
  if (!home) {throw new Error('Missing Codex profile.');}
  const key = join(dirname(home),'key-profile');
  try {
    if ((await lstat(key)).isDirectory() && (await lstat(join(key,'auth.json'))).isFile()) {return key;}
  } catch (error) {
    if (!hasErrorCode(error,'ENOENT')) {throw error;}
  }
  await mkdir(home,{recursive:true, mode:0o700});
  if (!(await lstat(home)).isDirectory()) {throw new Error('Invalid Codex profile.');}
  return home;
}

// BB can discover Hermes before the backend has written its full managed policy.
// ACP still gets the session MCP supplied by BB.
async function prepareHermesPolicy(directory:string):Promise<boolean> {
  await mkdir(directory, {recursive:true,mode:0o700});
  if (!(await lstat(directory)).isDirectory()) {return false;}
  const file = join(directory,'config.yaml');
  const tools = ['web','search','browser','x_search','youtube'];
  const policy = {platform_toolsets:{acp:['no_mcp']}, agent:{coding_context:'off',disabled_toolsets:tools}, compression:HERMES_COMPRESSION};
  try {
    await writeFile(file,JSON.stringify(policy),{mode:0o600,flag:'wx'});
  } catch (error) {
    if (!hasErrorCode(error,'EEXIST') || !(await lstat(file)).isFile()) {return false;}
    // SKAZ writes JSON (a subset of YAML). Preserve the selected model and its fallbacks.
    const saved = record(JSON.parse(await readFile(file,'utf8')));
    const agent = record(saved?.agent);
    if (saved && !saved.compression) {
      const next = file + '.' + randomUUID() + '.tmp';
      await writeFile(next,JSON.stringify({...saved,compression:HERMES_COMPRESSION}),{mode:0o600,flag:'wx'});
      await rename(next,file);
    }
    const disabled = agent?.disabled_toolsets;
    return agent?.coding_context === 'off' && Array.isArray(disabled)
      && tools.every(tool => disabled.includes(tool));
  }
  return true;
}

// A chat agent works through SKAZ's tools only. Its own shell could read the library, or any file, and
// send it out past every SKAZ permission: Codex runs sandboxed commands without asking, network included.
const NO_SHELL = ['features.shell_tool=false','features.unified_exec=false'];
const OPENCODE_DENIED = {websearch:'deny', webfetch:'deny', codesearch:'deny', browser:'deny', bash:'deny', shell:'deny'};

// Codex had a plan in every session until 0.145. Version 0.146 made it a setting, and later
// versions turned it off. An older Codex refuses to start with a setting it does not know.
async function planSetting(binary:string):Promise<string> {
  const text = await new Promise<string>(done => {
    execFile(binary,['--version'],{timeout:5000,encoding:'utf8'},(error,stdout) => done(error ? '' : stdout));
  });
  const [,major=0,minor=0] = (/\b(\d+)\.(\d+)\.\d+/u.exec(text) ?? []).map(Number);
  return major > 0 || minor >= 146 ? " -c 'tools.update_plan.enabled=true'" : '';
}

async function script(profile:string, id:Agent, binary:string) {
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
      '      export CODEX_HOME=' + key, '    fi ;;', 'esac',
      // BB launches app-server, possibly with its own -c overrides. The last one wins.
      'if [ "$1" = app-server ]; then set -- "$@" -c \'web_search="disabled"\''
        + NO_SHELL.map(value => " -c '" + value + "'").join('') + await planSetting(binary) + '; fi');
  }
  if (id === 'acp-opencode') {
    // Apply after accounts.json so refreshing provider keys never removes these limits.
    const permission = OPENCODE_DENIED;
    lines.push('export OPENCODE_DISABLE_PROJECT_CONFIG=1',
      'export OPENCODE_CONFIG_CONTENT=' + quote(JSON.stringify({permission})));
  }
  if (env.HERMES_MANAGED_DIR) {
    const ready = await prepareHermesPolicy(env.HERMES_MANAGED_DIR).catch(() => false);
    lines.push('if [ "$1" = acp ]; then', '  policy="$HERMES_MANAGED_DIR/config.yaml"',
      ready ? '  [ -s "$policy" ] && [ ! -L "$policy" ] || exit 1' : '  exit 1', 'fi');
  }
  return [...lines, 'exec ' + quote(binary) + ' "$@"', ''].join('\n');
}

async function winScript(profile:string, id:Agent, binary:string, ready:boolean) {
  if (!ready) { return '@echo off\r\nexit /b 1\r\n'; }
  const env = providerLoginEnv(profile, id);
  const lines = ['@echo off', 'setlocal disabledelayedexpansion'];
  for (const [name, value] of Object.entries(env)) {
    if (typeof value === 'string') { lines.push(cmdSet(name, value)); }
  }
  if (id === 'codex') {
    const key = join(profile, 'data', 'codex', 'account', 'key-profile');
    lines.push(
      'if /i not "%~1"=="login" if /i not "%~1"=="logout" if exist "' + join(key, 'auth.json') + '" ' + cmdSet('CODEX_HOME', key),
    );
    const plan = (await planSetting(binary)).replaceAll("'", '').trim();
    lines.push(
      `if "%~1"=="app-server" (`,
      `  ${cmdQuote(binary)} %* -c web_search="disabled" ${NO_SHELL.map(value => '-c ' + value).join(' ')}${plan ? ' ' + plan : ''}`,
      `  exit /b %ERRORLEVEL%`,
      `)`,
    );
  }
  if (id === 'acp-opencode') {
    const permission = OPENCODE_DENIED;
    lines.push(
      cmdSet('OPENCODE_DISABLE_PROJECT_CONFIG', '1'),
      cmdSet('OPENCODE_CONFIG_CONTENT', JSON.stringify({ permission })),
    );
  }
  if (env.HERMES_MANAGED_DIR) {
    const policyReady = await prepareHermesPolicy(env.HERMES_MANAGED_DIR).catch(() => false);
    if (!policyReady) { lines.push('if /i "%~1"=="acp" exit /b 1'); }
    else { lines.push(`if /i "%~1"=="acp" if not exist "${join(env.HERMES_MANAGED_DIR, 'config.yaml')}" exit /b 1`); }
  }
  lines.push(`${cmdQuote(binary)} %*`, 'exit /b %ERRORLEVEL%', '');
  return lines.join('\r\n');
}

async function findTool(searchPath:string, name:string, wrappers:string) {
  const win32 = process.platform === 'win32';
  const candidates = win32
    ? (name === 'opencode' ? ['opencode.exe', 'opencode.cmd', 'opencode-cli.exe', 'opencode'] : [`${name}.exe`, `${name}.cmd`, name])
    : [name];
  for (const dir of searchPath.split(delimiter)) {
    if (!isAbsolute(dir) || (win32 ? dir.toLowerCase() === wrappers.toLowerCase() : dir === wrappers)) {continue;}
    for (const candidate of candidates) {
      const file = join(dir,candidate);
      try {
        if (!win32) { await access(file,constants.X_OK); }
        if ((await stat(file)).isFile()) {return file;}
      } catch {continue;}
    }
  }
  return undefined;
}

// The bundled host launches providers by name. Give each its own HOME without changing
// the host's HOME or mixing a browser login with another provider's account files.
export async function prepareAccountTools(profile:string, searchPath:string, only?:Agent): Promise<string> {
  const win32 = process.platform === 'win32';
  const wrappers = join(profile,'bb-provider-tools','accounts');
  await mkdir(wrappers,{recursive:true,mode:0o700});
  const info = await lstat(wrappers);
  if (!info.isDirectory() || (!win32 && (info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0))) {
    throw new Error('The agent launcher directory is not private.');
  }
  const shared = sharedAgents(profile);
  const own = {'acp-hermes-agent':shared.hermes, 'acp-opencode':shared.opencode, codex:undefined};
  for (const [name,id] of Object.entries(agents)) {
    if (only && only !== id) {continue;}
    const target = join(wrappers, win32 ? `${name}.cmd` : name);
    // With the user's data, run the user's own version of the program.
    const binary = own[id] ? await findTool(dirname(own[id].binary),name,wrappers) : await findTool(searchPath,name,wrappers);
    if (!binary) {await rm(target,{force:true}); continue;}
    let ready = true;
    if (id === 'acp-opencode') {
      try { await prepareOpenCodeService(profile, binary); }
      catch {
        // Leave other agents usable without falling through to a global OpenCode.
        process.stderr.write('[bb] OpenCode private service setup failed.\n');
        ready = false;
      }
    }
    const tmp = join(wrappers,randomUUID());
    const body = win32
      ? await winScript(profile, id, binary, ready)
      : (ready ? await script(profile,id,binary) : '#!/bin/sh\nexit 1\n');
    try {
      await writeFile(tmp,body,{mode:0o700,flag:'wx'});
      await rename(tmp,target);
    } finally {await rm(tmp,{force:true});}
  }
  return wrappers;
}
