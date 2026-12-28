import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { toolSources } from './toolSources';

const setup = (source = 'npx lessons-mcp', kind = 'mcp') => {
  const confirm = vi.fn(async () => true);
  const consent = { owner: 7, confirm, chooseSkill: async () => resolve('SKILL.md') };
  const post = vi.fn(async () => ({
    ok: true as const, status: 200,
    data: { kind, name: 'Lessons', check_id: 'ticket', recipient: source, trust: 'unverified', id: 'lessons', active: true },
  }));
  return { consent, post, ...toolSources(post) };
};

describe('Privileged tool setup', () => {
  it('never sends malformed commands or addresses, or a renderer-supplied local file', async () => {
    const { consent, post, check } = setup();
    for (const input of ['npx pkg; ls', 'uvx ../app', 'npx -y pkg', 'uvx pkg arg', 'node app.js',
      'http://example.com/mcp', 'https://user:pass@example.org', 'https://example.org#x', 'uvx p\n']) {
      expect((await check(consent, 'mcp', input)).ok).toBe(false);
    }
    expect((await check(consent, 'skill', 'file:///SKILL.md')).ok).toBe(false);
    expect(consent.confirm).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  });

  it('checks after native permission and ties the separate add confirmation to one window and ticket', async () => {
    const { consent, post, check, connect } = setup();
    consent.confirm.mockResolvedValueOnce(false);
    expect((await check(consent, 'mcp', 'npx lessons-mcp')).ok).toBe(false);
    expect(post).not.toHaveBeenCalled();
    expect((await check(consent, 'mcp', 'npx lessons-mcp')).ok).toBe(true);
    expect(post).toHaveBeenCalledWith('/kb/settings/tools/check', { kind: 'mcp', url: 'npx lessons-mcp' });
    expect((await connect(consent, 'other')).ok).toBe(false);
    expect((await connect({ ...consent, owner: 8 }, 'ticket')).ok).toBe(false);
    consent.confirm.mockResolvedValueOnce(false);
    expect((await connect(consent, 'ticket')).ok).toBe(false);
    expect(post).toHaveBeenCalledTimes(1);
    expect((await connect(consent, 'ticket')).ok).toBe(true);
    expect(post).toHaveBeenLastCalledWith('/kb/settings/tools', {
      url: 'npx lessons-mcp', check_id: 'ticket', acknowledge_unverified: true,
    });
    expect((await connect(consent, 'ticket')).ok).toBe(false);
    expect(post).toHaveBeenCalledTimes(2);
  });

  it('rejects a ticket returned in place of the installed tool', async () => {
    const { consent } = setup();
    const { check, connect } = toolSources(async () => ({
      ok: true, status: 200, data: { kind: 'mcp', name: 'Lessons', check_id: 'ticket', recipient: 'Lessons' },
    }));
    expect((await check(consent, 'mcp', 'npx lessons-mcp')).ok).toBe(true);
    expect((await connect(consent, 'ticket')).ok).toBe(false);
  });

  it('checks a typed skill path only after native confirmation and distinguishes cancel from failure', async () => {
    const folder = resolve('Тест с пробелами');
    const url = pathToFileURL(resolve(folder, 'SKILL.md')).href;
    const { consent, check, post } = setup(url, 'skill');
    consent.confirm.mockResolvedValueOnce(false);
    expect(await check(consent, 'skill', folder)).toMatchObject({ ok: false, status: 499 });
    expect(await check({ ...consent, chooseSkill: async () => null }, 'skill', null)).toMatchObject({ status: 499 });
    expect(post).not.toHaveBeenCalled();
    for (const [value, address] of [[folder, pathToFileURL(folder + '/').href], [resolve(folder, 'SKILL.md'), url]] as const) {
      expect((await check(consent, 'skill', value)).ok).toBe(true);
      expect(post).toHaveBeenLastCalledWith('/kb/settings/tools/check', { kind: 'skill', url: address });
    }
  });

  it('checks only the skill selected in a native chooser', async () => {
    const url = pathToFileURL(resolve('SKILL.md')).href;
    const { consent, check, post } = setup(url, 'skill');
    expect((await check(consent, 'skill', null)).ok).toBe(true);
    expect(post).toHaveBeenCalledWith('/kb/settings/tools/check', { kind: 'skill', url });
  });
});
