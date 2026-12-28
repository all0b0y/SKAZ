// Навыки самого агента: одна команда — одна строка, инструкции с обычным именем файла открываются.
import { expect, it, vi } from 'vitest';
import { readBbSkill, readBbSkills } from '../skills';
import { fake } from './fakes';

const binding = { projectId: 'project', environmentId: null, providerId: 'codex' };
const policy = { isHumanizerEnabled: vi.fn(async () => true), setHumanizerEnabled: vi.fn() };
const row = (id: string, name: string, more: any = {}) => fake<object>({ id, name, scope: 'provider-user', description: id, providers: ['codex'], ...more });
function sdk(skills: Array<object>, commands: Array<string> = [], files: Array<string> = [], content = 'Инструкции') {
  const getContent = vi.fn(async (_request: { path: string }) => ({ content }));
  return Object.assign(fake<Parameters<typeof readBbSkill>[0]>({ skills: { list: vi.fn(async () => ({ skills })), listFiles: vi.fn(async () => ({ files })), getContent },
    projects: { commands: vi.fn(async () => ({ commands: commands.map(name => ({ source: 'skill', name })) })) } }), { getContent });
}
const withCommand = async (skills: Array<object>, commands: Array<string>) =>
  (await readBbSkills(sdk(skills, commands), binding, policy)).filter(item => item.command).map(item => [item.id, item.command]);

it('gives the command to the first skill of this agent and keeps every skill in the list', async () => {
  const skills = [row('of-hermes', 'summary', { providers: ['acp-hermes-agent'] }), row('mine', 'summary'), row('plugin', 'summary', { scope: 'plugin' }), row('other', 'notes')];
  expect(await withCommand(skills, ['/summary', 'notes'])).toEqual([['mine', '/summary'], ['other', '/notes']]);
  expect((await readBbSkills(sdk(skills, ['/summary']), binding, policy)).map(item => item.id)).toEqual(['of-hermes', 'mine', 'plugin', 'other']);
});

it('does not give the command to a skill that is switched off', async () => {
  policy.isHumanizerEnabled.mockResolvedValueOnce(false);
  const own = row('own', 'humanizer', { scope: 'plugin', pluginId: 'skaz' });
  expect(await withCommand([own, row('theirs', 'humanizer')], ['/humanizer'])).toEqual([['theirs', '/humanizer']]);
});

const read = (filePath: string, files: Array<string>) => {
  const client = sdk([row('skill', 'Skill', { filePath })], [], files);
  return readBbSkill(client, binding, 'skill').then(() => client.getContent.mock.calls[0]![0].path, () => 'refused');
};
it.each(['Итог встречи.md', 'план (2).md', 'SKILL-v1.2.MD', '授業.md', 'Мой й-ё план.md'.normalize('NFD'), 'हिन्दी नोट.md', 'thaiภาษาที่.md'])('opens %s', async name => {
  expect(await read('/skills/x/' + name, ['notes.txt', name])).toBe(name);
});
it.each(['..md', '.hidden.md', 'a\u202Emd.md', 'a\nb.md', String.raw`x\y.md`, 'script.sh', ' .md', 'a'.repeat(400) + '.md', '\u0301.md', 'a\u200Db.md'])(
  'does not open %j', async name => { expect(await read('/skills/x/' + name, [name])).toBe('refused'); });
it('falls back to SKILL.md, and opens nothing that the agent did not list', async () => {
  expect(await read('/skills/x/Итог.md', ['SKILL.md'])).toBe('SKILL.md');
  expect(await read('/skills/x/Итог.md', ['Другое.md'])).toBe('refused');
});
