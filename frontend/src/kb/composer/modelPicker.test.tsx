import { describe, expect, it } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { KbAgent } from '../../api/kb/types.gen';
import { agentUpdate, emptyAgentUpdates } from '../test/fakeAgentUpdates';
import { renderKb } from '../test/renderKb';
import { chatWorld, providersOf } from '../test/fixtures';

// The model picker and "Edit models…" (0.3.1 K2/K4, decisions Q10/Q15): Favorites on top, agents →
// provider sections → models with human names, hidden ones behind “N older” and in search.

type Model = KbAgent['models'][number];
const model = (id: string, provider: string, providerLabel: string, name: string, extra: Partial<Model> = {}): Model => ({
  id, label: `${providerLabel} · ${id}`, efforts: [], default_effort: null, provider, provider_label: providerLabel, name, tag: null,
  selected: extra.visible ?? true, visible: true, default_visible: true, favorite: false, ...extra,
});

function world() {
  const w = chatWorld();
  const hermes = w.agents.agents.find((a) => a.id === 'hermes')!;
  const models = [
    model('openai-codex:gpt-6.1-sol', 'openai-codex', 'ChatGPT or Codex subscription', 'GPT-6.1-sol'),
    model('openai-codex:gpt-6.1-sol-fast', 'openai-codex', 'ChatGPT or Codex subscription', 'GPT-6.1-sol', { tag: 'Fast' }),
    model('openrouter:deepseek-v4', 'openrouter', 'OpenRouter', 'DeepSeek V4'),
    model('openrouter:kimi-k3', 'openrouter', 'OpenRouter', 'Kimi K3', { visible: false, default_visible: false }),
  ];
  Object.assign(hermes, { state: 'ready', installed: true, signed_in: true, version: '0.22.2', reason: null, action: null, models,
    providers: providersOf(models) });
  w.agents.favorites = [{ engine: 'hermes', model: 'openrouter:deepseek-v4' }];
  hermes.models[2]!.favorite = true;
  return w;
}

async function openPicker(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await within(screen.getByRole('region', { name: 'Chats' })).findByRole('button', { name: /Why is there a logarithm/ }));
  await user.click(await screen.findByTestId('agent-picker'));
  return screen.findByRole('menu', { name: 'Agent and model' });
}

async function selectAgent(user: ReturnType<typeof userEvent.setup>, menu: HTMLElement, name: string) {
  const agents = within(within(menu).getByRole('group', { name: 'Agent' }));
  const button = agents.getByRole('button', { name });
  await user.click(button);
  await waitFor(() => expect(button).toHaveAttribute('aria-pressed', 'true'));
  return within(menu).getByRole('group', { name: 'Model' });
}

async function searchModels(user: ReturnType<typeof userEvent.setup>, menu: HTMLElement, query: string) {
  await user.click(within(menu).getByRole('button', { name: 'Search models' }));
  await user.type(within(menu).getByRole('textbox', { name: 'Search models' }), query);
}

function withDisabledRouter() {
  const w = world();
  const hermes = w.agents.agents.find((a) => a.id === 'hermes')!;
  const router = hermes.providers.find((p) => p.id === 'openrouter')!;
  Object.assign(router, { visible: false, shown: 0 });
  hermes.models.filter((m) => m.provider === router.id).forEach((m) => { m.visible = false; });
  return w;
}

describe('Model picker (K4)', () => {
  it('[feature:chat.picker] changes agent and effort and starts the offered update inside the picker', async () => {
    const user = userEvent.setup();
    const w = world();
    const updates = emptyAgentUpdates();
    updates.agents = [agentUpdate('hermes', { channel: 'npm', installed: '0.22.2', latest: '0.23', available: true, unseen: true })];
    w.agentUpdates = { ...updates, unseen: true };
    const { fake } = renderKb({ world: w });
    const menu = await openPicker(user);
    const picker = within(menu);
    await selectAgent(user, menu, 'Codex');
    await waitFor(() => expect(fake.calls).toContainEqual(expect.objectContaining({ method: 'PATCH', path: '/kb/chats/c1',
      body: expect.objectContaining({ engine: 'codex' }) })));
    await user.click(await picker.findByRole('radio', { name: 'High' }));
    await waitFor(() => expect(fake.calls).toContainEqual(expect.objectContaining({ method: 'PATCH', path: '/kb/chats/c1',
      body: expect.objectContaining({ engine: 'codex', effort: 'high' }) })));
    await user.click(await picker.findByRole('button', { name: 'Update Hermes Agent' }));
    expect(await picker.findByText('Updating…')).toBeInTheDocument();
    expect(fake.calls).toContainEqual(expect.objectContaining({ method: 'POST', path: '/kb/agents/hermes/update' }));
    expect(fake.calls).toContainEqual(expect.objectContaining({ method: 'POST', path: '/kb/agents/updates/seen' }));
  });

  it('retains a chat’s saved model, but cannot offer its disabled provider in the list, favorites or search', async () => {
    const user = userEvent.setup();
    const w = withDisabledRouter();
    Object.assign(w.chats.find((c) => c.id === 'c1')!, { engine: 'hermes', model: 'openrouter:deepseek-v4', effort: null });
    const { fake } = renderKb({ world: w });
    const picker = await openPicker(user);
    const menu = within(picker);
    expect(menu.getByRole('button', { name: 'GPT-6.1-sol' })).toBeInTheDocument();
    expect(menu.queryAllByRole('button', { name: /DeepSeek|Kimi/ })).toHaveLength(0);
    expect(menu.queryByRole('group', { name: 'Favorites' })).toBeNull();
    await searchModels(user, picker, 'openrouter');
    expect(menu.queryAllByRole('button', { name: /DeepSeek|Kimi/ })).toHaveLength(0);
    expect(screen.getByTestId('agent-picker')).toHaveAccessibleName(/DeepSeek V4.*provider disabled/i);
    await user.keyboard('{Escape}');
    const editor = screen.getByRole('textbox', { name: 'Message' });
    await user.click(editor);
    await user.keyboard('Keep this draft{Enter}');
    expect(editor).toHaveTextContent('Keep this draft');
    expect(screen.getByRole('button', { name: 'Send' })).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByRole('alert')).toHaveTextContent('OpenRouter is disabled');
    expect(fake.calls.some((c) => c.method === 'POST' && c.path.endsWith('/messages'))).toBe(false);
    expect(fake.calls.some((c) => c.method === 'PATCH' && c.path === '/kb/chats/c1')).toBe(false);
    expect(fake.world.chats.find((c) => c.id === 'c1')?.model).toBe('openrouter:deepseek-v4');
  });

  it('keeps the saved Wiki model without offering a disabled provider as a new choice', async () => {
    const user = userEvent.setup();
    const w = withDisabledRouter();
    w.wiki = { ...w.wiki, wiki_engine: 'hermes', wiki_model: 'openrouter:deepseek-v4', wiki_effort: null };
    const { fake } = renderKb({ world: w });
    await screen.findByRole('navigation', { name: 'Sections' });
    fireEvent.keyDown(window, { key: ',', metaKey: true });
    const dialog = within(await screen.findByRole('region', { name: 'Settings' }));
    await user.click(dialog.getByRole('button', { name: 'Defaults' }));
    const wiki = within(dialog.getByRole('group', { name: 'Wiki model' }));
    await user.click(await wiki.findByRole('button', { name: /Wiki model: Hermes, DeepSeek V4/i }));
    const menu = within(await screen.findByRole('menu', { name: 'Wiki model' }));
    expect(menu.getByRole('menuitemradio', { name: 'GPT-6.1-sol' })).toBeInTheDocument();
    expect(menu.queryAllByRole('menuitemradio', { name: /DeepSeek|Kimi/ })).toHaveLength(0);
    await user.type(menu.getByRole('searchbox', { name: 'Search models' }), 'deepseek');
    expect(menu.queryAllByRole('menuitemradio', { name: /DeepSeek/ })).toHaveLength(0);
    expect(wiki.getByRole('alert')).toHaveTextContent('OpenRouter is disabled');
    expect(fake.calls.some((c) => c.method === 'PUT' && c.path === '/kb/settings/wiki')).toBe(false);
    expect(fake.world.wiki.wiki_model).toBe('openrouter:deepseek-v4');
  });

  it('shows Favorites above the selected agent’s providers and reveals hidden models with “N older”', async () => {
    const user = userEvent.setup();
    renderKb({ world: world() });
    const menu = await openPicker(user);
    const favorites = within(menu).getByRole('group', { name: 'Favorites' });
    expect(menu.firstElementChild).toBe(favorites);
    expect(within(favorites).getByRole('button', { name: 'DeepSeek V4' })).toBeInTheDocument();
    const models = await selectAgent(user, menu, 'Hermes Agent');
    const providers = Array.from(models.querySelectorAll('.pk-prov'), (section) => section.textContent);
    expect(providers).toEqual(['ChatGPT or Codex subscription', 'OpenRouter']);
    expect(within(models).getByRole('button', { name: 'GPT-6.1-sol Fast' })).toBeInTheDocument();
    expect(within(models).queryByRole('button', { name: /Kimi K3/ })).not.toBeInTheDocument();
    await user.click(within(models).getByRole('button', { name: '1 older' }));
    expect(within(models).getByRole('button', { name: 'Kimi K3, hidden' })).toBeInTheDocument();
    // An agent with its own provider goes straight to its models, without a provider submenu.
    const codex = await selectAgent(user, menu, 'Codex');
    expect(within(codex).getByRole('button', { name: 'GPT-5.6-luna' })).toBeVisible();
    expect(within(codex).queryByRole('button', { name: 'Codex' })).toBeNull();
  });

  it('search finds hidden models too (marked hidden) and a hidden one can still be chosen', async () => {
    const user = userEvent.setup();
    const { fake } = renderKb({ world: world() });
    const menu = await openPicker(user);
    await searchModels(user, menu, 'kimi');
    const found = within(menu).getByRole('button', { name: 'Kimi K3, hidden' });
    expect(within(menu).queryByRole('group', { name: 'Favorites' })).not.toBeInTheDocument();
    await user.click(found);
    await waitFor(() => expect(fake.calls).toContainEqual(expect.objectContaining({
      method: 'PATCH', path: '/kb/chats/c1', body: expect.objectContaining({ engine: 'hermes', model: 'openrouter:kimi-k3' }) })));
  });

  it('[feature:chat.picker] ★ and ⇧Click star a model; the star is saved on the backend', async () => {
    const user = userEvent.setup();
    const { fake } = renderKb({ world: world() });
    const menu = await openPicker(user);
    await user.click(within(menu).getByRole('button', { name: 'Edit models' }));
    const editor = within(await screen.findByRole('dialog', { name: 'Edit models' }));
    await user.type(editor.getByRole('searchbox', { name: 'Find a model' }), 'GPT-5.6-luna');
    await user.click(editor.getByRole('button', { name: 'Add to favorites: GPT-5.6-luna' }));
    await waitFor(() => expect(fake.calls).toContainEqual(expect.objectContaining({
      method: 'PATCH', path: '/kb/agents/models', body: { changes: [{ kind: 'favorite', engine: 'codex', model: 'gpt-5.6-luna', value: true }] } })));
    expect(await editor.findByRole('button', { name: 'Remove from favorites: GPT-5.6-luna', pressed: true })).toBeVisible();
    await user.click(editor.getByRole('button', { name: 'Close' }));
    await user.click(screen.getByTestId('agent-picker'));
    const reopened = within(await screen.findByRole('menu', { name: 'Agent and model' }));
    const favorites = reopened.getByRole('group', { name: 'Favorites' });
    expect(within(favorites).getByRole('button', { name: /^GPT-5\.6-luna(?:\s*Medium)?$/ })).toBeVisible();
    // ⇧Click stars instead of choosing.
    const models = within(reopened.getByRole('group', { name: 'Model' }));
    const opus = models.getByRole('button', { name: 'Sonnet 5.5' });
    fireEvent.click(opus, { shiftKey: true });
    await waitFor(() => expect(fake.calls).toContainEqual(expect.objectContaining({
      method: 'PATCH', path: '/kb/agents/models', body: { changes: [{ kind: 'favorite', engine: 'claude_code', model: 'claude-sonnet-5-5', value: true }] } })));
    expect(fake.calls.some((c) => c.method === 'PATCH' && c.path === '/kb/chats/c1')).toBe(false);
  });

  it('a hidden agent is left out of the picker unless it is the chat’s own', async () => {
    const user = userEvent.setup();
    const w = world();
    w.agents.agents.find((a) => a.id === 'codex')!.visible = false;
    renderKb({ world: w });
    const menu = await openPicker(user);
    const agents = within(within(menu).getByRole('group', { name: 'Agent' }));
    expect(agents.queryByRole('button', { name: 'Codex' })).not.toBeInTheDocument();
    expect(agents.getByRole('button', { name: 'Claude Code', pressed: true })).toBeInTheDocument();
  });
});

describe('Edit models (K4)', () => {
  it('keeps checked models while disabled across a restart; only kept choices return on enable', async () => {
    const user = userEvent.setup();
    const app = renderKb({ world: world() });
    const edit = async () => {
      await user.click(within(await openPicker(user)).getByRole('button', { name: 'Edit models' }));
      const dialog = within(await screen.findByRole('dialog', { name: 'Edit models' }));
      await user.click(dialog.getByRole('button', { name: /^OpenRouter/ }));
      return dialog;
    };
    const dialog = await edit();
    await user.click(dialog.getByRole('checkbox', { name: /Kimi K3/ }));
    await waitFor(() => expect(dialog.getByRole('button', { name: /^OpenRouter.*2\/2/ })).toBeVisible());
    await user.click(dialog.getByRole('switch', { name: /OpenRouter/ }));
    await waitFor(() => expect(dialog.getByRole('button', { name: /^OpenRouter.*0\/2/ })).toBeVisible());
    expect(dialog.getByRole('checkbox', { name: /DeepSeek V4/ })).toBeChecked();
    expect(dialog.getByRole('checkbox', { name: /Kimi K3/ })).toBeChecked();
    expect(dialog.getByRole('button', { name: /^ChatGPT or Codex subscription.*2\/2/ })).toBeVisible();

    app.unmount();
    const restarted = renderKb({ world: app.fake.world });
    const reopened = await edit();
    expect(reopened.getByRole('switch', { name: /OpenRouter/ })).not.toBeChecked();
    expect(reopened.getByRole('checkbox', { name: /DeepSeek V4/ })).toBeChecked();
    expect(reopened.getByRole('checkbox', { name: /Kimi K3/ })).toBeChecked();
    await user.click(reopened.getByRole('checkbox', { name: /DeepSeek V4/ }));
    await user.click(reopened.getByRole('switch', { name: /OpenRouter/ }));
    await waitFor(() => expect(reopened.getByRole('button', { name: /^OpenRouter.*1\/2/ })).toBeVisible());
    expect(reopened.getByRole('checkbox', { name: /DeepSeek V4/ })).not.toBeChecked();
    expect(reopened.getByRole('checkbox', { name: /Kimi K3/ })).toBeChecked();
    expect(restarted.fake.world.agents.favorites).toContainEqual({ engine: 'hermes', model: 'openrouter:deepseek-v4' });
    await user.click(reopened.getByRole('button', { name: 'Close' }));
    const menu = await openPicker(user);
    const models = await selectAgent(user, menu, 'Hermes Agent');
    expect(within(models).getByRole('button', { name: 'Kimi K3' })).toBeInTheDocument();
    expect(within(menu).queryAllByRole('button', { name: /DeepSeek/ })).toHaveLength(0);
  });

  it('opens from the picker on the agent, toggles models, providers and agents, Show defaults / Hide all', async () => {
    const user = userEvent.setup();
    const { fake } = renderKb({ world: world() });
    const menu = await openPicker(user);
    await user.click(within(menu).getByRole('button', { name: 'Edit models' }));
    const dialog = await screen.findByRole('dialog', { name: 'Edit models' });
    const side = within(dialog).getByRole('navigation', { name: 'Agents and providers' });
    await user.click(within(within(side).getByRole('region', { name: 'Hermes Agent' })).getByRole('button', { name: /OpenRouter/ }));
    expect(within(dialog).getByRole('heading', { name: 'Hermes Agent · OpenRouter' })).toBeInTheDocument();
    await user.click(within(dialog).getByRole('checkbox', { name: /Kimi K3/ }));
    await waitFor(() => expect(fake.calls).toContainEqual(expect.objectContaining({
      method: 'PATCH', path: '/kb/agents/models', body: { changes: [{ kind: 'model', engine: 'hermes', model: 'openrouter:kimi-k3', value: true }] } })));
    await waitFor(() => expect(within(dialog).getByRole('checkbox', { name: /Kimi K3/ })).toBeChecked());
    await user.click(within(dialog).getByRole('button', { name: 'Hide all' }));
    await waitFor(() => expect(within(dialog).getByRole('checkbox', { name: /DeepSeek V4/ })).not.toBeChecked());
    await user.click(within(dialog).getByRole('button', { name: 'Show defaults' }));
    await waitFor(() => expect(within(dialog).getByRole('checkbox', { name: /DeepSeek V4/ })).toBeChecked());
    expect(within(dialog).getByRole('checkbox', { name: /Kimi K3/ })).not.toBeChecked();
    await user.click(within(side).getByRole('switch', { name: 'Enable OpenRouter' }));
    await waitFor(() => expect(fake.calls).toContainEqual(expect.objectContaining({
      body: { changes: [{ kind: 'provider', engine: 'hermes', provider: 'openrouter', value: false }] } })));
    // The default agent (Claude Code here) can't be hidden; another can.
    expect(within(side).getByRole('switch', { name: 'Show Claude Code in the picker' })).toBeDisabled();
    await user.click(within(side).getByRole('switch', { name: 'Show Codex in the picker' }));
    await waitFor(() => expect(fake.world.agents.agents.find((a) => a.id === 'codex')!.visible).toBe(false));
  });

  it('searches every model of every agent', async () => {
    const user = userEvent.setup();
    renderKb({ world: world() });
    const menu = await openPicker(user);
    await user.click(within(menu).getByRole('button', { name: 'Edit models' }));
    const dialog = await screen.findByRole('dialog', { name: 'Edit models' });
    await user.type(within(dialog).getByRole('searchbox', { name: 'Find a model' }), 'sonnet');
    const rows = within(dialog).getAllByRole('checkbox');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.closest('li')).toHaveTextContent('Claude Code');
  });

  it('opens from Settings → Models too', async () => {
    const user = userEvent.setup();
    renderKb({ world: world() });
    await screen.findByRole('navigation', { name: 'Sections' });
    fireEvent.keyDown(window, { key: ',', metaKey: true });
    const settings = await screen.findByRole('region', { name: 'Settings' });
    await user.click(within(settings).getByRole('button', { name: /^Defaults$/ }));
    const row = within(settings).getByRole('group', { name: 'Models in the picker' });
    expect(row).not.toHaveTextContent(/ shown/); // models screen v2: just the button, no count
    await user.click(within(row).getByRole('button', { name: 'Edit models…' }));
    expect(await screen.findByRole('dialog', { name: 'Edit models' })).toBeInTheDocument();
  });
});
