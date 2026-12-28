import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it } from 'vitest';
import { chatWorld } from '../test/fixtures';
import { finishAnswer } from '../test/fakeKb';
import { renderKb } from '../test/renderKb';

it('[feature:chat.queue] holds follow-ups in the right chat, allows removal and sends the next after completion', async () => {
  const user = userEvent.setup();
  const world = chatWorld();
  world.hold = true;
  const { services, fake } = renderKb({ world });
  // Hold the real feed request until the answer completes, as a backend long poll would.
  // An immediate empty fake response would instead start the idle polling delay.
  const respond = fake.requestMock.getMockImplementation()!;
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  fake.requestMock.mockImplementation(async (request) => {
    if (request.path === '/kb/chats/c1/events') { await held; }
    return respond(request);
  });
  await act(async () => {
    await services.chats.getState().load('c1');
    services.chats.getState().open('c1');
  });
  const send = async (text: string, button: string) => {
    const editor = screen.getByRole('textbox', { name: 'Message' });
    editor.textContent = text;
    fireEvent.input(editor);
    await user.click(await screen.findByRole('button', { name: button }));
    await screen.findByRole('button', { name: 'Stop the answer' });
  };
  const calls = () => fake.calls.filter((request) => request.method === 'POST' && request.path.endsWith('/messages'));
  await send('First', 'Send');
  await send('Drop this', 'Queue message');
  await send('Next', 'Queue message');
  expect(calls()).toHaveLength(1);
  const queue = within(screen.getByRole('region', { name: 'Queued messages' }));
  await user.click(queue.getByRole('button', { name: /2 Queued Drop this/u }));
  await user.click(queue.getAllByRole('button', { name: 'Remove' })[0]!);
  expect(queue.getByRole('button', { name: /1 Queued Next/u })).toBeVisible();
  act(() => { services.chats.getState().open('c7'); });
  expect(screen.queryByRole('region', { name: 'Queued messages' })).toBeNull();
  expect(fake.requestMock).toHaveBeenCalledWith(expect.objectContaining({ path: '/kb/chats/c1/events' }));
  await act(async () => {
    finishAnswer(fake.world, 'c1');
    release();
  });
  await waitFor(() => expect(calls()).toHaveLength(2));
  expect(calls()[1]).toMatchObject({ path: '/kb/chats/c1/messages', body: { text: 'Next' } });
  expect(services.chats.getState().currentId).toBe('c7');
});

it('[feature:chat.queue] Send now stops the current turn before dispatching the chosen message', async () => {
  const user = userEvent.setup();
  const world = chatWorld();
  world.hold = true;
  const { services, fake } = renderKb({ world });
  const chats = services.chats;
  await act(async () => {
    chats.getState().open('c1');
    await chats.getState().load('c1');
    await chats.getState().send({ text: 'First', mentions: [], quotes: [], attachments: [] }, {});
  });
  const editor = screen.getByRole('textbox', { name: 'Message' });
  editor.textContent = 'Send earlier';
  fireEvent.input(editor);
  await user.click(await screen.findByRole('button', { name: 'Queue message' }));
  const queue = within(await screen.findByRole('region', { name: 'Queued messages' }));
  await user.click(queue.getByRole('button', { name: /1 Queued/u }));
  await user.click(queue.getByRole('button', { name: 'Send now' }));
  await waitFor(() => expect(screen.queryByRole('region', { name: 'Queued messages' })).toBeNull());
  const posts = fake.calls.filter((call) => call.method === 'POST' && call.path.includes('/messages'));
  expect(posts[1]?.path).toMatch(/\/stop$/u);
  expect(posts[2]).toMatchObject({ body: { text: 'Send earlier' } });
});
