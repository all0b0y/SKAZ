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

it('[feature:materials.actions] reads a scanned page in the selected material and updates the preview', async () => {
  const world = docWorld();
  const item = world.materials.find((m) => m.id === 'm-tb')!;
  item.origin = { type: 'file', file_name: 'sample.pdf', url: null, display_format: 'document' };
  item.fragments.forEach((f) => { f.page = 2; });
  world.displays = { [item.id]: { format: 'document', page_count: 2, content: '<section><figure data-asset="picture"></figure></section>' } };
  world.paperPages = { [item.id]: [{ page: 1, image: 'data:image/webp;base64,UklGRg==', width: 600, height: 840 }] };
  world.textRegions = { [item.id]: { engine: 'vision', regions: [{
    page: 1, text: 'First principles', confidence: 0.96, rect: { x: 0.1, y: 0.1, w: 0.4, h: 0.1 },
  }] } };
  const { fake } = renderKb({ world, prefs: { section: 'materials' } });
  fireEvent.click(await screen.findByTestId('all-materials'));
  const catalog = within(await screen.findByRole('region', { name: 'All materials' }));
  fireEvent.click(await catalog.findByRole('button', { name: /^Textbook/ }));
  const details = within(catalog.getByRole('complementary', { name: 'Material details' }));
  fireEvent.click(await details.findByRole('button', { name: 'Read the text on these pages' }));
  await waitFor(() => expect(details.queryAllByLabelText('Pages without text').length).toBe(0));
  expect(fake.world.materials.find((m) => m.id === item.id)?.fragments.at(-1)?.text).toBe('First principles');
  expect(fake.calls.filter((req) => req.path === '/kb/materials/m-tb')).toHaveLength(3);
});
