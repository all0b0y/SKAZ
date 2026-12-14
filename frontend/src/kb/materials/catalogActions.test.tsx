import { expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { docWorld } from '../test/fakeBridge';
import { renderKb } from '../test/renderKb';

async function preview(title: RegExp) {
  const showInFinder = vi.fn(async () => true);
  const app = renderKb({ world: docWorld(), prefs: { section: 'materials' }, bridge: { showInFinder } });
  fireEvent.click(await screen.findByTestId('all-materials'));
  const catalog = within(await screen.findByRole('region', { name: 'All materials' }));
  fireEvent.click(await catalog.findByRole('button', { name: title }));
  const details = within(catalog.getByRole('complementary', { name: 'Material details' }));
  await details.findByText('Kind');
  return { ...app, catalog, details, showInFinder };
}

it('[feature:materials.actions] opens the source and asks about the selected article', async () => {
  const { details, services } = await preview(/Cross-entropy explained/);
  expect(details.getByRole('link', { name: 'Open the original' })).toHaveAttribute('href', 'https://example.org/cross-entropy-explained');
  fireEvent.click(details.getByRole('button', { name: 'Ask' }));
  expect(services.ui.getState().center).toBe('chat');
  await waitFor(() => expect(screen.queryByRole('region', { name: 'All materials' })).toBeNull());
});

it('[feature:materials.actions] reveals the PDF and confirms its deletion after previewing wiki effects', async () => {
  const { details, fake, showInFinder } = await preview(/^Textbook/);
  fireEvent.click(details.getByRole('button', { name: 'Show in folder' }));
  expect(showInFinder).toHaveBeenCalledWith({ kind: 'material', id: 'm-tb' });
  fireEvent.click(details.getByRole('button', { name: 'Remove' }));
  const dialog = within(await screen.findByTestId('delete-material'));
  const remove = dialog.getByRole('button', { name: 'Delete' });
  await waitFor(() => expect(remove).toBeEnabled());
  expect(fake.calls.some((c) => c.path === '/kb/materials/m-tb/delete-preview')).toBe(true);
  expect(fake.calls.some((c) => c.method === 'DELETE')).toBe(false);
  fireEvent.click(remove);
  await waitFor(() => expect(fake.calls.some((c) => c.method === 'DELETE' && c.path === '/kb/materials/m-tb')).toBe(true));
});

it('[feature:materials.cards] starts the deck from the selected material', async () => {
  const { details } = await preview(/Cross-entropy explained/);
  fireEvent.click(details.getByRole('button', { name: 'Make cards' }));
  const dialog = within(await screen.findByRole('dialog', { name: 'New deck' }));
  expect(dialog.getByLabelText('Deck name')).toHaveValue('Cross-entropy explained');
});
