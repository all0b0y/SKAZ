import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it } from 'vitest';
import { baseWorld } from '../test/fakeBridge';
import { chatWorld } from '../test/fixtures';
import { renderKb } from '../test/renderKb';

it.each(['skaz', 'personal'] as const)('ordinary text pins the %s connection shown by the composer', async (mode) => {
  const world = chatWorld();
  const chat = world.chats.find((row) => row.id === 'c1')!;
  chat.profile_mode = mode;
  world.agents.agents.find((row) => row.id === chat.engine)!.personal_profile_available = true;
  const { fake } = renderKb({ world });
  const user = userEvent.setup();
  await user.click(await within(screen.getByRole('region', { name: 'Chats' })).findByRole('button', { name: /Why is there a logarithm/ }));
  const centre = within(screen.getByRole('region', { name: 'Chat' }));
  expect(centre.queryByRole('button', { name: /Chat connection/ })).toBeNull();
  await waitFor(() => expect(centre.queryByText(/Checking your agent profile/)).toBeNull());
  await user.click(centre.getByRole('textbox', { name: 'Message' }));
  await user.keyboard('One plain question{Enter}');
  const sends = () => fake.calls.filter((c) => c.method === 'POST' && c.path.endsWith('/messages'));
  await waitFor(() => expect(sends()).toHaveLength(1));
  expect(sends()[0]).toMatchObject({ path: '/kb/chats/c1/messages', body: { text: 'One plain question', expected_target: {
    engine: chat.engine, model: chat.model, effort: chat.effort, profile_mode: mode,
  } } });
});

it('previews without connecting; only the confirmed chat checks the personal profile', async () => {
  const world = baseWorld();
  const codex = world.agents.agents.find((row) => row.id === 'codex');
  if (!codex) { throw new Error('Missing fixture agent'); }
  codex.personal_profile_available = true;
  world.agents.default = 'codex';
  const { fake, services } = renderKb({ world });
  const user = userEvent.setup();
  const settings = async () => {
    await user.click(await screen.findByRole('button', { name: /^Settings(,|$)/ }));
    const dialog = within(await screen.findByRole('dialog', { name: 'Settings' }));
    await user.click(dialog.getByRole('button', { name: 'Chat' }));
    return dialog;
  };
  let panel = await settings();
  await panel.findByRole('button', { name: 'Use my profile in this chat' });
  await user.click(panel.getByRole('button', { name: 'Close' }));
  expect(fake.calls.some(c => c.path.endsWith('/profile'))).toBe(false);
  panel = await settings();
  await user.click(await panel.findByRole('button', { name: 'Use my profile in this chat' }));
  await panel.findByRole('button', { name: 'Use SKAZ tools only' });
  const bound = services.chats.getState().currentId;
  expect(bound).toBeTruthy();
  await waitFor(() => expect(fake.calls.some(c => c.method === 'GET' && c.path.startsWith(`/kb/chats/${bound}/profile`))).toBe(true));
  act(() => services.chats.getState().open(null));
  await panel.findByRole('button', { name: 'Use my profile in this chat' });
  expect(services.chats.getState().draftAgent?.profile_mode).not.toBe('personal');
  expect(fake.calls.filter(c => c.path.endsWith('/last-choice'))).toHaveLength(0);
  act(() => services.chats.getState().open(bound));
  await user.click(await panel.findByRole('button', { name: 'Use SKAZ tools only' }));
  await panel.findByRole('button', { name: 'Use my profile in this chat' });
  expect(fake.calls.filter(c => c.path.includes('logout'))).toHaveLength(0);
});
