import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it } from 'vitest';
import { createFakeBridge } from '../test/fakeBridge';
import { chatWorld, questionPart } from '../test/fixtures';
import { chatMessage } from '../test/fakeKb';
import { renderKb } from '../test/renderKb';

async function answeringChat() {
  const world = chatWorld();
  const chat = world.chats.find(c => c.id === 'c2')!;
  chat.messages = [chatMessage('reply', 1, 'assistant', chat.created_at, [
    { type: 'text', text: 'Reading the lecture' },
  ], { state: 'streaming' })];
  const fake = createFakeBridge(world);
  const route = fake.requestMock.getMockImplementation()!;
  let confirmStop!: () => void;
  const stopped = new Promise<void>(resolve => { confirmStop = resolve; });
  let stopCalls = 0;
  fake.requestMock.mockImplementation(async request => {
    if (request.path.endsWith('/stop')) { stopCalls++; await stopped; }
    return route(request);
  });
  const { services } = renderKb({ bridge: fake.bridge });
  const user = userEvent.setup();
  const side = within(screen.getByRole('region', { name: 'Chats' }));
  await user.click(await side.findByRole('button', { name: /What did I miss in lecture 8/ }));
  const editor = screen.getByRole('textbox', { name: 'Message' });
  await screen.findByRole('button', { name: 'Stop the answer' });
  return { user, services, fake, side, editor, confirmStop, stopCalls: () => stopCalls,
    posts: () => fake.calls.filter(call => call.method === 'POST' && call.path.endsWith('/messages')) };
}

it('keeps follow-ups per chat, announces blocked Enter and waits for confirmed Stop before sending the first once', async () => {
  const { user, side, editor, stopCalls, posts, confirmStop } = await answeringChat();
  await user.type(editor, 'First follow-up{Enter}Second follow-up{Enter}');
  const first = screen.getByRole('button', { name: 'Queued 1 of 2: First follow-up' });
  expect(editor).toHaveTextContent(/^$/);
  expect(screen.getByText('Queued after this answer')).toHaveAttribute('aria-live', 'polite');
  await user.keyboard('{Enter}');
  expect(screen.getByText('Enter sends after Stop · the answer isn’t interrupted')).toBeVisible();
  expect(stopCalls()).toBe(0);
  await user.click(first);
  const menu = screen.getByRole('menu', { name: 'Queued message' });
  expect(menu).toHaveTextContent('Next');
  expect(within(menu).getByRole('menuitem', { name: 'Send — after Stop' })).toHaveAttribute('aria-disabled', 'true');
  await user.keyboard('{Escape}');
  expect(first).toHaveFocus();
  await user.click(side.getByRole('button', { name: /Transformer paper review/ }));
  expect(screen.queryByRole('region', { name: 'Chat follow-ups' })).toBeNull();
  await user.click(screen.getByRole('tab', { name: /What did I miss in lecture 8/ }));
  await user.click(screen.getByRole('button', { name: 'Stop the answer' }));
  const stopping = screen.getByRole('button', { name: 'Stopping…' });
  expect(stopping).toHaveAttribute('aria-disabled', 'true');
  await user.click(stopping);
  expect(screen.getByText('Waiting for Stop to finish')).toBeVisible();
  await user.click(editor);
  await user.keyboard('{Enter}{Enter}');
  expect(posts()).toHaveLength(0);
  expect(stopCalls()).toBe(1);
  await act(async () => confirmStop());
  expect(await screen.findByText('Not sent · Enter sends 1')).toBeVisible();
  fireEvent.keyDown(editor, { key: 'Enter', isComposing: true });
  fireEvent.keyDown(editor, { key: 'Enter', shiftKey: true });
  expect(posts()).toHaveLength(0);
  fireEvent.keyDown(editor, { key: 'Enter' });
  fireEvent.keyDown(editor, { key: 'Enter', repeat: true });
  await waitFor(() => expect(posts()).toHaveLength(1));
  expect(posts()[0]?.body).toMatchObject({ text: 'First follow-up' });
  expect(await screen.findByRole('button', { name: 'Queued 1 of 1: Second follow-up' })).toBeVisible();
});

it('edits or removes only the chosen chip and sends a requested clarification ahead of the queue', async () => {
  const { user, editor, fake, services, posts } = await answeringChat();
  await user.type(editor, 'Keep{Enter}Edit this{Enter}Remove this{Enter}');
  await user.click(screen.getByRole('button', { name: 'Queued 3 of 3: Remove this' }));
  await user.click(screen.getByRole('menuitem', { name: 'Remove' }));
  await user.click(screen.getByRole('button', { name: 'Queued 2 of 2: Edit this' }));
  await user.click(screen.getByRole('menuitem', { name: 'Edit in the field' }));
  expect(editor).toHaveFocus();
  expect(editor).toHaveTextContent('Edit this');
  expect(screen.getByRole('button', { name: 'Queued 1 of 1: Keep' })).toBeVisible();
  fake.world.chats.find(c => c.id === 'c2')!.messages[0]!.parts.push(questionPart('clarify'));
  await act(async () => services.chats.getState().load('c2'));
  expect(await screen.findByRole('button', { name: 'Send' })).toBeVisible();
  await user.keyboard('{Enter}');
  await waitFor(() => expect(posts()).toHaveLength(1));
  expect(posts()[0]?.body).toMatchObject({ text: 'Edit this' });
  expect(screen.getByRole('button', { name: 'Queued 1 of 1: Keep' })).toBeVisible();
});

it('keeps unsent references with their chip, preserves a separate draft, and retains the chip after a refused send', async () => {
  const { user, services, fake, editor, posts, confirmStop } = await answeringChat();
  await user.type(editor, 'Read');
  act(() => services.composer.getState().push([{ kind: 'mention', ref: { type: 'page', id: 'p-entropy', title: 'Entropy' } }]));
  await waitFor(() => expect(editor).toHaveTextContent('Entropy'));
  await user.keyboard('{Enter}Unrelated draft');
  const chip = screen.getByRole('button', { name: /Queued 1 of 1: Read.*Entropy/ });
  await user.click(screen.getByRole('button', { name: 'Stop the answer' }));
  await act(async () => confirmStop());
  await screen.findByText('Not sent · ready to send');
  fake.world.failures['POST /kb/chats/c2/messages'] = { status: 409, detail: 'Temporarily unavailable' };
  await user.click(chip);
  await user.click(screen.getByRole('menuitem', { name: 'Send now' }));
  expect(await screen.findByText('Temporarily unavailable')).toBeVisible();
  expect(editor).toHaveTextContent(/^Unrelated draft$/);
  expect(chip).toBeVisible();
  delete fake.world.failures['POST /kb/chats/c2/messages'];
  await user.click(chip);
  await user.click(screen.getByRole('menuitem', { name: 'Send now' }));
  await waitFor(() => expect(chip).not.toBeInTheDocument());
  expect(posts()).toHaveLength(2);
  expect(posts()[1]?.body).toMatchObject({ mentions: [{ id: 'p-entropy' }] });
  expect(editor).toHaveTextContent(/^Unrelated draft$/);
});

it('holds the queue after an early terminal snapshot until the Stop request itself completes', async () => {
  const { user, editor, fake, services, posts, confirmStop } = await answeringChat();
  await user.type(editor, 'First{Enter}');
  await user.click(screen.getByRole('button', { name: 'Stop the answer' }));
  const chat = fake.world.chats.find(c => c.id === 'c2')!;
  chat.state = 'idle';
  chat.messages[0]!.state = 'cancelled';
  await act(async () => services.chats.getState().load(chat.id));
  await user.type(editor, '{Enter}Second{Enter}{Enter}');
  expect(screen.getByRole('button', { name: 'Stopping…' })).toHaveAttribute('aria-disabled', 'true');
  expect(screen.getByRole('button', { name: 'Queued 2 of 2: Second' })).toBeVisible();
  expect(posts()).toHaveLength(0);
  await act(async () => confirmStop());
  await screen.findByText('Not sent · Enter sends 1');
  fireEvent.keyDown(editor, { key: 'Enter' });
  fireEvent.keyDown(editor, { key: 'Enter' });
  await waitFor(() => expect(posts()).toHaveLength(1));
  expect(posts()[0]?.body).toMatchObject({ text: 'First' });
});

function queuedLabels() {
  return screen.queryAllByRole('button', { name: /^Queued [0-9]+ of/ }).map(button => button.getAttribute('aria-label'));
}

it.each([false, true])('keeps the clarification in the composer through Stop and sends only on a fresh Enter (existing queue: %s)', async (queued) => {
  const { user, editor, fake, services, posts, confirmStop } = await answeringChat();
  const chat = fake.world.chats.find(c => c.id === 'c2')!;
  if (queued) { await user.type(editor, 'First{Enter}Second{Enter}'); }
  const original = queued ? ['Queued 1 of 2: First', 'Queued 2 of 2: Second'] : [];
  expect(queuedLabels()).toEqual(original);
  chat.messages[0]!.parts.push(questionPart('stop-overlap'));
  await act(async () => services.chats.getState().load(chat.id));
  expect(editor).toHaveAttribute('aria-placeholder', 'Pick an option above, or just type…');
  await user.click(screen.getByRole('button', { name: 'Stop the answer' }));
  const reply = 'Lecture eight — page 19';
  await user.type(editor, reply + '{Enter}{Enter}');
  expect(editor.textContent).toBe(reply);
  expect(screen.getByText('Waiting for Stop to finish')).toBeVisible();
  expect(queuedLabels()).toEqual(original);
  expect(posts()).toHaveLength(0);

  // The backend may publish a terminal snapshot before the pending Stop request settles.
  chat.state = 'idle';
  chat.messages[0]!.state = 'cancelled';
  await act(async () => services.chats.getState().load(chat.id));
  await user.keyboard('{Enter}');
  expect(editor.textContent).toBe(reply);
  expect(queuedLabels()).toEqual(original);
  await act(async () => confirmStop());
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Stopping…' })).toBeNull());
  expect(screen.queryByText('Waiting for Stop to finish')).toBeNull();
  expect(editor.textContent).toBe(reply);
  expect(queuedLabels()).toEqual(original);
  expect(posts()).toHaveLength(0);

  await user.keyboard('{Enter}');
  await waitFor(() => expect(posts()).toHaveLength(1));
  expect(posts()[0]?.body).toMatchObject({ text: reply });
  expect(queuedLabels()).toEqual(original);
});
