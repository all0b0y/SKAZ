import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it } from 'vitest';
import { renderKb } from '../test/renderKb';
import { docWorld } from '../test/fakeBridge';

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
