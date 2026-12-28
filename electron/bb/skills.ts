import { basename } from 'node:path';
import type { BbSkill } from '../../frontend/src/api/bbCapabilities';
import { record, text } from './capabilityValues';
import type { CapabilityValue } from './capabilityValues';

interface Workspace { projectId: string; environmentId: string | null }
type SkillTarget = Workspace & { skillId: string };
interface SkillBinding extends Workspace { providerId: string }

export interface BbSkillSdk {
  skills: {
    list(input: Workspace): Promise<CapabilityValue>;
    listFiles(input: SkillTarget): Promise<CapabilityValue>;
    getContent(input: SkillTarget & { path: string }): Promise<CapabilityValue>;
  };
  projects: { commands(input: Workspace & { provider: string }): Promise<CapabilityValue> };
}

export interface BbSkillPolicy {
  isHumanizerEnabled(): Promise<boolean>;
  setHumanizerEnabled(enabled: boolean): Promise<void>;
}

interface SkillEntry extends Omit<BbSkill, 'enabled' | 'command'> {
  own: boolean;
  markdown: string | null;
}

function scope(value: unknown): value is BbSkill['scope'] {
  return value === 'bb-builtin' || value === 'bb-project' || value === 'bb-user' || value === 'plugin'
    || value === 'provider-project' || value === 'provider-user' || value === 'shared-project' || value === 'shared-user';
}

function workspace(binding: SkillBinding): Workspace {
  return { projectId: binding.projectId, environmentId: binding.environmentId };
}

async function catalogue(sdk: BbSkillSdk, binding: SkillBinding): Promise<Array<SkillEntry>> {
  const rows = record(await sdk.skills.list(workspace(binding)))?.skills;
  if (!Array.isArray(rows)) {throw new Error('Invalid agent skills.');}
  return rows.flatMap((value): Array<SkillEntry> => {
    const row = record(value);
    const id = text(row?.id, 512);
    const name = text(row?.name, 256);
    if (!row || !id || !name || !scope(row.scope) || !Array.isArray(row.providers)) {return [];}
    const providers = row.providers.filter((p): p is string => text(p, 128) !== null);
    const filePath = text(row.filePath);
    return [{ id, name, description: text(row.description), scope: row.scope, providers,
      own: row.scope === 'plugin' && row.pluginId === 'skaz' && name === 'humanizer',
      markdown: filePath ? basename(filePath) : null }];
  });
}

function skillCommands(value: unknown): Set<string> {
  const commands = record(value)?.commands;
  if (!Array.isArray(commands)) {return new Set();}
  return new Set(commands.flatMap((raw) => {
    const row = record(raw);
    const name = text(row?.name, 256)?.replace(/^\//u, '');
    return row?.source === 'skill' && name && /^[a-zA-Z0-9_.:-]+$/u.test(name) ? [name] : [];
  }));
}

export async function readBbSkills(sdk: BbSkillSdk, binding: SkillBinding, policy: BbSkillPolicy): Promise<Array<BbSkill>> {
  const [entries, commands] = await Promise.all([
    catalogue(sdk, binding),
    sdk.projects.commands({ ...workspace(binding), provider: binding.providerId }),
  ]);
  const available = skillCommands(commands);
  const enabled = entries.some(({ own }) => own) ? await policy.isHumanizerEnabled() : null;
  return entries.map(({ id, name, description, scope, providers, own }) => ({
    id, name, description, scope, providers, enabled: own ? enabled : null,
    ...(own && { skazSetting: 'humanizer' as const }),
    command: (!providers.length || providers.includes(binding.providerId))
      && !(own && enabled === false) && available.delete(name) ? '/' + name : null,
  }));
}

function markdownName(name: string) {
  return Array.from(name).length <= 255 && !name.trimStart().startsWith('.') && !name.includes('..')
    && !/\p{Default_Ignorable_Code_Point}/u.test(name) && /^(?:\p{L}\p{M}*|[\p{Nd} ._()-])+\.md$/iu.test(name);
}

export async function readBbSkill(sdk: BbSkillSdk, binding: SkillBinding, skillId: string): Promise<string> {
  const skill = (await catalogue(sdk, binding)).find(({ id }) => id === skillId);
  if (!skill) {throw new Error('This skill is no longer available.');}
  const target = { ...workspace(binding), skillId };
  const files = record(await sdk.skills.listFiles(target))?.files;
  const preferred = skill.markdown;
  const path = Array.isArray(files) && preferred && markdownName(preferred) && files.includes(preferred)
    ? preferred : Array.isArray(files) && files.includes('SKILL.md') ? 'SKILL.md' : null;
  if (!path) {throw new Error('This skill has no readable instructions.');}
  const result = record(await sdk.skills.getContent({ ...target, path }));
  if (typeof result?.content !== 'string' || result.content.length > 256 * 1024) {
    throw new Error('These skill instructions are unavailable.');
  }
  return result.content;
}

export async function setBbSkillEnabled(
  sdk: BbSkillSdk, binding: SkillBinding, policy: BbSkillPolicy, skillId: string, enabled: boolean,
): Promise<void> {
  const skill = (await catalogue(sdk, binding)).find(({ id }) => id === skillId);
  if (!skill?.own) {throw new Error('This skill is managed by its native agent.');}
  await policy.setHumanizerEnabled(enabled);
}
