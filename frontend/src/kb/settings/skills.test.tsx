import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderKb } from '../test/renderKb';
import { chatWorld } from '../test/fixtures';

const openSettings = async () => {
  await screen.findByRole('navigation', { name: 'Sections' });
  fireEvent.keyDown(window, { key: ',', metaKey: true });
  return screen.findByRole('region', { name: 'Settings' });
};
const row = (dialog: HTMLElement, label: string) => within(dialog).getByRole('group', { name: label });

describe('Settings → Tools → Skills', () => {
  it('[feature:settings.tools] previews checked sources and adds through the privileged bridge only', async () => {
    const user = userEvent.setup();
    const source = 'https://example.com/mcp';
    const ticket = { name: 'Lessons', recipient: source, kind: 'mcp' as const, check_id: 'one',
      trust: 'unverified' as const, tools: [{ name: 'lesson_list' }] };
    const checkToolSource = vi.fn(async () => ({ ok: true as const, status: 200, data: ticket }));
    const connectToolSource = vi.fn(async () => ({
      ok: true as const, status: 201, data: { ...ticket, id: 'ext-1', active: true },
    }));
    const { fake } = renderKb({ world: chatWorld(), bridge: { checkToolSource, connectToolSource } });
    const sheet = within(await openSettings());
    await user.click(sheet.getByRole('button', { name: 'Tools' }));
    const add = await sheet.findByRole('button', { name: 'Add MCP' });
    await waitFor(() => expect(add).toBeEnabled());
    await user.click(add);
    const form = within(await screen.findByRole('dialog', { name: 'Add an MCP connection' }));
    await user.type(form.getByRole('textbox', { name: 'Command or URL' }), source);
    await user.click(form.getByRole('button', { name: 'Check source' }));
    expect(checkToolSource).toHaveBeenCalledWith('mcp', source);
    expect(await form.findByText('lesson_list')).toBeVisible();
    expect(form.getByText('Unverified publisher')).toBeVisible();
    expect(connectToolSource).not.toHaveBeenCalled();
    await user.click(form.getByRole('button', { name: 'Add' }));
    expect(connectToolSource).toHaveBeenCalledWith('one');
    expect(await sheet.findByRole('switch', { name: 'Lessons' })).toBeChecked();
    expect(fake.calls.some(req => req.method === 'POST' && req.path.startsWith('/kb/settings/tools'))).toBe(false);
  });

  it('[feature:settings.tools] opens, refreshes, switches off and removes a saved MCP server', async () => {
    const user = userEvent.setup();
    const world = chatWorld();
    world.externalTools = [{ kind: 'mcp', name: 'Lessons', id: 'ext-1', active: true,
      recipient: 'https://example.com/mcp', tools: [{ name: 'lesson_list' }] }];
    const { fake } = renderKb({ world });
    const sheet = within(await openSettings());
    await user.click(sheet.getByRole('button', { name: 'Tools' }));
    await user.click(await sheet.findByRole('button', { name: '1 tool' }));
    expect(sheet.getByText('lesson_list')).toBeVisible();
    expect(fake.calls).toContainEqual(expect.objectContaining({ method: 'POST', path: '/kb/settings/tools/ext-1/refresh' }));
    await user.click(sheet.getByRole('switch', { name: 'Lessons' }));
    await waitFor(() => expect(fake.world.externalTools?.[0]?.active).toBe(false));
    expect(sheet.getByRole('button', { name: 'Refresh tools' })).toBeDisabled();
    await user.click(sheet.getByRole('button', { name: 'Remove connection' }));
    await waitFor(() => expect(fake.world.externalTools).toEqual([]));
    expect(sheet.getByText('No connections yet')).toBeVisible();
  });

  it('shows SKAZ’s own Humanizer, on by default, with a status per agent', async () => {
    const user = userEvent.setup();
    renderKb({ world: chatWorld() });
    const dialog = await openSettings();
    const nav = within(dialog).getByRole('navigation', { name: 'Settings sections' });
    const work = within(nav).getByRole('heading', { name: 'Work' }).nextElementSibling;
    const tools = within(nav).getByRole('button', { name: 'Tools' });
    expect(work?.contains(tools)).toBe(true);
    expect(tools).toBeInTheDocument();
    await user.click(within(nav).getByRole('button', { name: 'Tools' }));
    expect(within(dialog).getByRole('region', { name: 'Skills' })).toBeVisible();
    await user.click(await within(dialog).findByRole('button', { name: 'Details' }));
    expect(within(dialog).getByRole('heading', { name: 'Tools', level: 3 })).toBeInTheDocument();
    expect(dialog).toHaveTextContent(
      'One setup for Codex, Claude Code, Hermes and OpenCode.',
    );
    const humanizer = row(dialog, 'Humanizer');
    // C1-b: Humanizer is for ordinary chat replies only, not wiki processing, cards or tests.
    expect(humanizer).toHaveTextContent('Writes like a person: no filler, no AI tells. Used only in ordinary chat replies, not wiki processing, cards or tests. Quotes from sources are never changed.');
    expect(humanizer).toHaveTextContent('v3.1.0 · MIT · github.com/blader/humanizer');
    expect(await within(humanizer).findByRole('switch', { name: 'Humanizer' })).toBeChecked();
    expect(within(dialog).getByRole('region', { name: 'Skills' })).toContainElement(humanizer);
    const applies = within(dialog).getByRole('region', { name: 'Applies to' });
    expect(await within(row(applies, 'Codex')).findByText('Loaded')).toBeInTheDocument();
    expect(within(row(applies, 'Claude Code')).getByText('Loaded')).toBeInTheDocument();
    expect(within(row(applies, 'Hermes Agent')).getByText('Hermes Agent is not installed.')).toBeInTheDocument();
    expect(dialog).toHaveTextContent('Turning it off applies from the next answer; running answers finish as they started.');
  });

  it('switching it off is sent at once and every agent reads Off without reopening Settings', async () => {
    const user = userEvent.setup();
    const { fake } = renderKb({ world: chatWorld() });
    const dialog = await openSettings();
    await user.click(within(dialog).getByRole('button', { name: 'Tools' }));
    expect(within(dialog).getByRole('region', { name: 'Skills' })).toBeVisible();
    await user.click(await within(dialog).findByRole('button', { name: 'Details' }));
    const toggle = await within(row(dialog, 'Humanizer')).findByRole('switch', { name: 'Humanizer' });
    await user.click(toggle);
    await waitFor(() => expect(fake.calls).toContainEqual(expect.objectContaining({
      method: 'PUT', path: '/kb/settings/skills/humanizer', body: { enabled: false },
    })));
    const applies = within(dialog).getByRole('region', { name: 'Applies to' });
    await waitFor(() => expect(within(row(applies, 'Codex')).getByText('Off')).toBeInTheDocument());
    expect(within(row(applies, 'Claude Code')).getByText('Off')).toBeInTheDocument();
    expect(within(row(applies, 'Hermes Agent')).getByText('Off')).toBeInTheDocument();
    expect(toggle).not.toBeChecked();
    expect(dialog).toHaveTextContent('Off: agents write without Humanizer from the next answer.');

    await user.click(toggle);
    await waitFor(() => expect(within(row(applies, 'Codex')).getByText('Loaded')).toBeInTheDocument());
    expect(toggle).toBeChecked();
  });

  it('an agent that becomes ready reads Loaded without reopening Settings', async () => {
    const user = userEvent.setup();
    const { services, fake } = renderKb({ world: chatWorld() });
    const world = fake.world;
    const dialog = await openSettings();
    await user.click(within(dialog).getByRole('button', { name: 'Tools' }));
    expect(within(dialog).getByRole('region', { name: 'Skills' })).toBeVisible();
    await user.click(await within(dialog).findByRole('button', { name: 'Details' }));
    const hermes = () => row(within(dialog).getByRole('region', { name: 'Applies to' }), 'Hermes Agent');
    expect(await within(hermes()).findByText('Hermes Agent is not installed.')).toBeInTheDocument();
    world.agents.agents = world.agents.agents.map((a) => (a.id === 'hermes' ? { ...a, state: 'ready', installed: true, signed_in: true } : a));
    await act(() => services.agents.getState().refresh());
    await waitFor(() => expect(within(hermes()).getByText('Loaded')).toBeInTheDocument());
  });

  it('search finds the Humanizer row by humanizer, skills, writing and AI style', async () => {
    const user = userEvent.setup();
    renderKb({ world: chatWorld() });
    const dialog = await openSettings();
    const search = within(dialog).getByRole('searchbox', { name: 'Find a setting' });
    for (const query of ['humanizer', 'skills', 'writing', 'AI style']) {
      await user.clear(search);
      await user.type(search, query);
      expect(within(dialog).getByRole('group', { name: 'Humanizer' }), query).toBeInTheDocument();
    }
  });
});
