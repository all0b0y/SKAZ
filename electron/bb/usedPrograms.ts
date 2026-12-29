import { randomUUID } from 'node:crypto';
import { constants, existsSync } from 'node:fs';
import { access, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, delimiter, dirname, isAbsolute, join, normalize } from 'node:path';
import { agentForProvider } from '../../frontend/src/api/bbAccountRoutes';
import { BB_PROVIDER_IDS } from '../../frontend/src/api/bbProviders';
import type { BbProviderId } from '../../frontend/src/api/bbProviders';
import { record } from './capabilityValues';
import { locateProgram, prepareAgentDirectory } from './installedCli';

// Files that only appear once SKAZ has worked with the agent in this profile. Their presence is enough.
const traces: Record<BbProviderId, Array<string>> = {
  codex: ['codex/account/profile/auth.json', 'codex/account/key-profile/auth.json'],
  'acp-hermes-agent': ['agents/hermes-home/auth.json', 'agents/hermes-policy/accounts.json'],
  'acp-opencode': ['agents/opencode/data/opencode/auth.json', 'agents/opencode/accounts.json'],
};

async function recorded(agents: string) {
  try { return record(JSON.parse(await readFile(join(agents, 'shared-logins.json'), 'utf8'))); }
  catch { return undefined; }
}

/** The recorded path, only while it still is that agent's own program. */
async function usable(file: unknown, name: string) {
  if (typeof file !== 'string' || !isAbsolute(file) || normalize(file) !== file || /[\r\n\0]/u.test(file)) { return undefined; }
  if (basename(file).replace(/\.(?:exe|cmd)$/iu, '') !== name) { return undefined; }
  try {
    await access(file, constants.X_OK);
    return (await stat(file)).isFile() ? file : undefined;
  } catch { return undefined; }
}

async function keep(profile: string, searchPath: () => Promise<string>) {
  const data = join(profile, 'data');
  const agents = join(data, 'agents');
  const target = join(agents, 'installed-cli');
  if (existsSync(target)) { return; }
  await prepareAgentDirectory(profile, agents);
  const before = await recorded(agents);
  const bin = join(profile, 'bb-provider-tools', 'bin');
  const draft = join(agents, '.installed-cli-' + randomUUID());
  await mkdir(draft, { mode: 0o700 });
  try {
    for (const id of BB_PROVIDER_IDS) {
      const name = agentForProvider[id];
      const earlier = record(before?.[name]);
      if (!earlier && !traces[id].some(file => existsSync(join(data, file)))) { continue; }
      const own = await locateProgram(profile, id, bin);
      if (own) { continue; }
      const file = await usable(earlier?.binary, name)
        ?? await locateProgram(profile, id, bin, (await searchPath()).split(delimiter));
      if (file && dirname(file) !== bin) { await writeFile(join(draft, name), file, { mode: 0o600, flag: 'wx' }); }
    }
    // The whole folder appears at once. While it exists, permissions change only on the user's request.
    await rename(draft, target);
  } finally { await rm(draft, { recursive: true, force: true }); }
}

const running = new Map<string, Promise<void>>();

/**
 * Before 0.5.0 SKAZ ran the installed agents without a permission file. Once after the update, keep the
 * ones this profile already worked with. Their sign-ins are not read, copied or changed here.
 */
export function keepUsedPrograms(profile: string, searchPath: () => Promise<string>) {
  let job = running.get(profile);
  if (!job) {
    // Without this step the agents can still be allowed in Settings, so it never stops the start.
    job = keep(profile, searchPath).catch(() => { process.stderr.write('[bb] could not keep the installed agents\n'); })
      .finally(() => { running.delete(profile); });
    running.set(profile, job);
  }
  return job;
}
