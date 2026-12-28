import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it } from 'vitest';
import { renderKb } from '../test/renderKb';
import { chatWorld } from '../test/fixtures';

it('[feature:home.start] limits the first question to the chosen folder and material mode', async () => {
  const user = userEvent.setup();
  const { fake, services } = renderKb({ world: chatWorld() });
  const group = within(await screen.findByRole('radiogroup', { name: 'Answer from' }));
  const scope = await screen.findByRole('button', { name: /Choose a folder or topic/ });
  await waitFor(() => expect(scope).toBeEnabled());
  await user.click(group.getByRole('radio', { name: 'Materials' }));
  await user.click(scope);
  const folder = fake.world.folders.find((f) => f.id === 'phys')!;
  await user.click(await screen.findByRole('button', { name: new RegExp(folder.name + '.*1 material$') }));
  expect(scope).toHaveTextContent(folder.name);
  await user.type(screen.getByTestId('message-input'), 'What should I review?{Enter}');
  await waitFor(() => expect(services.chats.getState().currentId).toBeTruthy());
  const id = services.chats.getState().currentId!;
  expect(fake.world.chatSearchRules?.[id]).toMatchObject({ sources_only: true, sources: [folder.id], mode: 'materials' });
  await waitFor(() => expect(fake.world.chats.find((c) => c.id === id)?.messages.length).toBeGreaterThan(0));
});

it('[feature:home.start] chooses a real wiki topic, clears it for Agent and sends the suggestion', async () => {
  const user = userEvent.setup();
  const { fake, services } = renderKb({ world: chatWorld() });
  const scope = await screen.findByRole('button', { name: /Choose a folder or topic/ });
  await waitFor(() => expect(scope).toBeEnabled());
  await user.click(scope);
  const topic = fake.world.pages.find((p) => p.kind === 'concept')!;
  await user.click(await screen.findByText(topic.title, { selector: '.kb-home-scope button' }));
  expect(services.chats.getState().draftSearchRules?.sources[0]?.id).toEqual(topic.id);
  await user.click(screen.getByRole('radio', { name: 'Agent' }));
  expect(services.chats.getState().draftSearchRules?.sources).toEqual([]);
  await user.click(screen.getByRole('button', { name: 'Help me plan a study session' }));
  await waitFor(() => expect(services.chats.getState().currentId).toBeTruthy());
  expect(fake.world.chatSearchRules?.[services.chats.getState().currentId!]?.mode).toBe('agent');
});
