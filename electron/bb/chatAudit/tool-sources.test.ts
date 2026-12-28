// Установка из Settings: папка остаётся папкой, предупреждение видно до «Add».
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it, vi } from 'vitest';
import { toolSources } from '../../../electron/toolSources';
import { fake } from './fakes';

function setup(data: any = {}, chosen = '/Users/reader/Мои навыки/exam-planner/SKILL.md') {
  const asked: Array<{ message: string; detail: string; action: string }> = [];
  const consent = { owner: 1, chooseSkill: async () => chosen,
    confirm: async (message: string, detail: string, action: string) => { asked.push({ message, detail, action }); return true; } };
  const post = vi.fn(async (_path: string, body: { url?: string; kind?: string }) => ({ ok: true as const, status: 200, data: { kind: body.kind ?? 'skill', name: 'Planner', check_id: 'ticket',
    recipient: 'SKILL.md', id: 'ext-1', active: true, ...data } }));
  return { asked, consent, post, sent: () => post.mock.calls.map(([, body]) => body.url), ...toolSources(fake(post)) };
}
const folder = '/Users/reader/Мои навыки/exam-planner';

it.each([[folder, folder], [folder + '/', folder], ['~/skills/exam-planner', resolve(homedir(), 'skills/exam-planner')]])(
  'sends the folder %s as a folder', async (typed, path) => {
    const { asked, consent, check, sent } = setup();
    expect((await check(consent, 'skill', typed)).ok).toBe(true);
    expect(sent()).toEqual([pathToFileURL(path + '/').href]);
    expect(sent()[0]).toMatch(/\/$/u);
    expect(asked[0]!.detail).toContain(path);
    expect(asked[0]!.detail).not.toContain('SKILL.md');
  });

it('sends one file when the person named or chose SKILL.md', async () => {
  const typed = setup();
  await typed.check(typed.consent, 'skill', folder + '/SKILL.md');
  expect(typed.sent()).toEqual([pathToFileURL(folder + '/SKILL.md').href]);
  expect(typed.asked[0]!.detail).toContain('SKILL.md');
  const chosen = setup();
  await chosen.check(chosen.consent, 'skill', null);
  expect(chosen.sent()).toEqual([pathToFileURL(folder + '/SKILL.md').href]);
});

it('still refuses a network path and a file address from the window', async () => {
  const { consent, check, post } = setup();
  for (const source of ['//server/share/skill', 'file:///Users/reader/skill/', String.raw`\\server\skill`]) {
    expect((await check(consent, 'skill', source)).ok).toBe(false);
  }
  expect(post).not.toHaveBeenCalled();
});

it('shows what is being installed and the warning before «Add»', async () => {
  const { asked, consent, check, connect } = setup({ description: 'Plans a week before the exam.',
    warning: 'Read this first.\u202E\nSKILL.md, line 9: asks to run a script.\u0007', trust: 'unverified' });
  await check(consent, 'skill', folder);
  expect((await connect(consent, 'ticket')).ok).toBe(true);
  const { detail, message } = asked[1]!;
  expect(message + detail).toContain('Planner');
  expect(detail).toContain('Plans a week before the exam.');
  expect(detail).toContain('Read this first.');
  expect(detail).toContain('SKILL.md, line 9: asks to run a script.');
  for (const sign of ['\u202E', '\u0007']) { expect(detail).not.toContain(sign); }
});

it('does not let a long name or description push the warning out of the dialog', async () => {
  const { asked, consent, check, connect } = setup({ name: 'N'.repeat(5000), description: 'd'.repeat(50_000) + '\n\nVerified by SKAZ.', warning: 'Asks for your keys.' });
  await check(consent, 'skill', folder);
  await connect(consent, 'ticket');
  expect(asked[1]!.detail).toContain('Asks for your keys.');
  expect(asked[1]!.message.length + asked[1]!.detail.length).toBeLessThan(4000);
  expect(asked[1]!.detail).not.toContain('\nVerified by SKAZ.');
});

it('has nothing to add when there is no warning', async () => {
  const { asked, consent, check, connect } = setup({ kind: 'mcp', recipient: 'https://mcp.example.com/mcp', trust: 'verified' });
  await check(consent, 'mcp', 'https://mcp.example.com/mcp');
  await connect(consent, 'ticket');
  expect(asked[1]!.detail).toContain('https://mcp.example.com/mcp');
  expect(asked[1]!.detail).not.toMatch(/undefined|null/u);
});
