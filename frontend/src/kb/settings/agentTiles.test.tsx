import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it } from 'vitest';
import { renderKb } from '../test/renderKb';
import { chatWorld } from '../test/fixtures';

async function openModels() {
  await screen.findByRole('navigation', { name: 'Sections' });
  fireEvent.keyDown(window, { key: ',', metaKey: true });
  const dialog = await screen.findByRole('dialog', { name: 'Settings' });
  fireEvent.click(within(dialog).getByRole('button', { name: /^Models/ }));
  return dialog;
}

it('offers only catalogued ready agents and remembers each agent’s model through its selected tile', async () => {
  const user = userEvent.setup();
  const { fake } = renderKb({ world: chatWorld() });
  const dialog = await openModels();
  const grid = await within(dialog).findByRole('radiogroup', { name: 'Default agent' });
  expect(within(grid).getAllByRole('radio').map(tile => tile.getAttribute('aria-label'))).toEqual(['Codex', 'Claude Code']);
  const codex = within(grid).getByRole('radio', { name: 'Codex' });
  expect(codex).toHaveTextContent('2 of 2 models');
  const claude = within(grid).getByRole('radio', { name: 'Claude Code', checked: true });
  claude.focus();
  await user.keyboard('{Home}');
  await waitFor(() => expect(codex).toHaveAttribute('aria-checked', 'true'));
  expect(codex).toHaveFocus();
  expect(claude.tabIndex).toBe(-1);
  await user.keyboard('{Enter}');
  const menu = await screen.findByRole('menu', { name: 'Chat model for Codex' });
  await user.click(within(menu).getByRole('menuitemradio', { name: 'GPT-5.6-luna-mini' }));
  await waitFor(() => expect(fake.world.agents.agents.find(a => a.id === 'codex')?.last_choice?.model).toBe('gpt-5.6-luna-mini'));
  expect(codex).toHaveTextContent('GPT-5.6-luna-mini');
  expect(codex).toHaveFocus();
  await user.keyboard('{End}');
  await waitFor(() => expect(claude).toHaveAttribute('aria-checked', 'true'));
  expect(claude).toHaveTextContent('Opus 5.5');
  expect(codex).toHaveTextContent('GPT-5.6-luna-mini');
  expect(fake.calls.filter(c => c.method === 'POST' && c.path === '/kb/chats')).toHaveLength(0);
});

it('navigates from the actual nonready count to the Set up group, focusing it and copying only the catalog command', async () => {
  const user = userEvent.setup();
  const world = chatWorld();
  const manual = world.agents.agents.find(a => a.id === 'codex')!;
  Object.assign(manual, { state: 'not_installed', installed: false, signed_in: false, action: 'install' });
  manual.install.manual_command = 'catalogue supplied setup';
  const { fake } = renderKb({ world });
  const dialog = await openModels();
  const more = within(dialog).getByRole('button', { name: /More agents/i });
  expect(more).toHaveTextContent('+2');
  await user.click(more);
  const setup = await within(dialog).findByRole('region', { name: 'Set up more agents' });
  expect(setup).toHaveFocus();
  expect(within(setup).queryByText('OpenCode')).toBeNull();
  expect(within(setup).queryByText(/Custom ACP/i)).toBeNull();
  expect(within(setup).getByText(manual.install.manual_command)).toBeVisible();
  await user.click(within(setup).getByRole('button', { name: 'Copy command for Codex' }));
  expect(await navigator.clipboard.readText()).toBe(manual.install.manual_command);
  expect(fake.calls.filter(c => c.method === 'POST' && c.path.endsWith('/install'))).toHaveLength(0);
  expect(within(within(dialog).getByRole('region', { name: 'Ready agents' })).getByRole('group', { name: 'Claude Code' })).toBeVisible();
});

it('keeps a disconnected engine out of the model visibility editor as the live catalog changes', async () => {
  const user = userEvent.setup();
  const { fake, services } = renderKb({ world: chatWorld() });
  const dialog = await openModels();
  await user.click(within(dialog).getByRole('radio', { name: 'Claude Code', checked: true }));
  await user.click(within(await screen.findByRole('menu', { name: 'Chat model for Claude Code' })).getByRole('menuitem', { name: 'Edit models…' }));
  const editor = await screen.findByRole('dialog', { name: 'Edit models' });
  const nav = within(editor).getByRole('navigation', { name: 'Agents and providers' });
  expect(within(nav).queryByRole('region', { name: 'Hermes Agent' })).toBeNull();
  const selected = fake.world.agents.agents.find(a => a.id === 'claude_code');
  if (!selected) { throw new Error('Missing fixture agent'); }
  selected.state = 'signed_out';
  selected.signed_in = false;
  await act(async () => services.agents.getState().refresh());
  expect(within(nav).queryByRole('region', { name: 'Claude Code' })).toBeNull();
  expect(await within(editor).findByRole('heading', { name: /Codex/ })).toBeInTheDocument();
});

it('names the default chat agent while a new chat model leaves the independent Wiki profile intact', async () => {
  const user = userEvent.setup();
  const world = chatWorld();
  const agent = world.agents.agents.find(a => a.id === world.agents.default);
  if (!agent) { throw new Error('Missing default agent in fixture'); }
  agent.name = 'Claude Code local';
  world.wiki.wiki_remembered = { claude_code: { model: 'claude-opus-5-5', effort: 'low' } };
  const wikiProfile = structuredClone(world.wiki);
  const { fake } = renderKb({ world });
  const dialog = await openModels();
  const wiki = await within(dialog).findByRole('button', { name: 'Wiki model: Default agent’s own setting' });
  const tile = within(dialog).getByRole('radio', { name: agent.name, checked: true });
  await user.click(tile);
  const models = await screen.findByRole('menu', { name: 'Chat model for ' + agent.name });
  await user.click(within(models).getByRole('menuitemradio', { name: 'Sonnet 5.5' }));
  await waitFor(() => expect(tile).toHaveTextContent('Sonnet 5.5'));
  expect(wiki).toHaveTextContent('Default chat agent · Claude Code local');
  expect(fake.world.wiki).toEqual(wikiProfile);
  expect(fake.calls.filter(c => c.method !== 'GET' && c.path === '/kb/settings/wiki')).toHaveLength(0);
  expect(fake.calls.filter(c => c.method === 'POST' && c.path.endsWith('/messages'))).toHaveLength(0);
});

it('keeps the existing Wiki fallback when the catalog does not resolve its default engine', async () => {
  const world = chatWorld();
  world.agents.agents = [];
  renderKb({ world });
  const dialog = await openModels();
  const wiki = await within(dialog).findByRole('button', { name: 'Wiki model: Default agent’s own setting' });
  expect(wiki).toHaveTextContent('Default agent’s own setting');
  expect(wiki).not.toHaveTextContent('Claude');
});
