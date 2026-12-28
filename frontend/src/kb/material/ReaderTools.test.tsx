import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it } from 'vitest';
import { renderKb } from '../test/renderKb';
import { docWorld } from '../test/fakeBridge';

async function selectText() {
  const user = userEvent.setup();
  const r = renderKb({ world: docWorld() });
  await screen.findByRole('navigation', { name: 'Sections' });
  act(() => r.services.ui.getState().openDocument({ type: 'material', id: 'm-tb' }));
  const text = await screen.findByText(/Entropy is the average uncertainty/);
  const range = document.createRange();
  range.setStart(text.firstChild!, 0);
  range.setEnd(text.firstChild!, 7);
  window.getSelection()!.removeAllRanges();
  window.getSelection()!.addRange(range);
  fireEvent.mouseUp(text);
  const bar = within(await screen.findByRole('toolbar', { name: 'Selected text' }));
  return { ...r, user, bar };
}

it('[feature:reader.annotate] keeps a coloured underline and comment, deletes it and undoes the deletion', async () => {
  const { user, bar, fake } = await selectText();
  await user.click(bar.getByRole('button', { name: 'Underline' }));
  const form = within(await screen.findByRole('form', { name: 'Edit annotation' }));
  await user.click(form.getByRole('button', { name: 'Green' }));
  await user.type(form.getByRole('textbox', { name: 'Comment' }), 'Definition');
  await user.click(form.getByRole('button', { name: 'Keep' }));
  const mark = await screen.findByTitle('Definition');
  expect(mark).toHaveAttribute('data-style', 'underline');
  expect(mark).toHaveAttribute('data-color', 'green');
  await user.click(mark);
  await user.click(await screen.findByRole('button', { name: 'Delete highlight' }));
  expect(screen.queryByTitle('Definition')).toBeNull();
  await user.click(await screen.findByRole('button', { name: 'Undo' }));
  expect(await screen.findByTitle('Definition')).toHaveTextContent('Entropy');
  expect(fake.calls.filter((c) => c.method === 'POST' && c.path.endsWith('/annotations'))).toHaveLength(2);
});

it('[feature:reader.ask] copies the selected words with page and sends the quote to the composer', async () => {
  const { user, bar } = await selectText();
  await user.click(bar.getByRole('button', { name: 'Copy' }));
  await waitFor(async () => expect(await navigator.clipboard.readText()).toBe('Entropy (p. 31)'));
  await user.click(bar.getByRole('button', { name: 'Ask' }));
  await waitFor(() => expect(screen.getByTestId('message-input')).toHaveTextContent('Entropy'));
});

it('[feature:reader.bookmark] saves a page, returns to it from Bookmarks and removes it', async () => {
  const user = userEvent.setup();
  const { services, fake } = renderKb({ world: docWorld() });
  await screen.findByRole('navigation', { name: 'Sections' });
  const ui = services.ui.getState();
  act(() => ui.openDocument({ type: 'material', id: 'm-tb' }));
  const doc = within(await screen.findByRole('complementary', { name: 'Document' }));
  const button = await doc.findByRole('button', { name: 'Bookmark this page' });
  await waitFor(() => expect(button).toBeEnabled());
  await user.click(button);
  await waitFor(() => expect(button).toHaveAttribute('aria-pressed', 'true'));
  const panel = () => user.click(doc.getByRole('button', { name: 'Contents and bookmarks' }));
  await panel();
  await user.click(doc.getByRole('button', { name: /Entropy is the average/ }));
  expect(button).toHaveAttribute('aria-pressed', 'false');
  await panel();
  await user.click(doc.getByRole('tab', { name: 'Bookmarks' }));
  await user.click(doc.getByRole('button', { name: /Page 30/ }));
  expect(button).toHaveAttribute('aria-pressed', 'true');
  await user.click(button);
  await waitFor(() => expect(button).toHaveAttribute('aria-pressed', 'false'));
  expect(fake.calls.some((call) => call.method === 'DELETE' && call.path.includes('/m-tb/bookmarks/'))).toBe(true);
});
