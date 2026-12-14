import { expect, it } from 'vitest';
import { fireEvent, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { docWorld } from '../test/fakeBridge';
import { renderKb } from '../test/renderKb';

it('[feature:materials.list] previews, opens and remembers the shelf for a folder', async () => {
  const user = userEvent.setup();
  const { services } = renderKb({ world: docWorld(), prefs: { section: 'materials' } });
  await user.click(await screen.findByTestId('all-materials'));
  const panel = within(await screen.findByRole('region', { name: 'All materials' }));
  await panel.findByRole('grid');
  await user.selectOptions(panel.getByRole('combobox', { name: 'Folder' }), 'ml');
  await user.click(panel.getByTitle('Shelf'));
  expect(services.prefs.getState().materialView).toBe('cards');
  const book = await panel.findByRole('button', { name: /Cross-entropy explained/ });
  await user.click(book);
  const details = within(panel.getByRole('complementary', { name: 'Material details' }));
  expect(await details.findByText('Source')).toBeVisible();
  expect(services.ui.getState().docMaterialId).toBeNull();
  await user.click(details.getByRole('button', { name: 'Open' }));
  expect(services.ui.getState().docMaterialId).toBe('m-ce');
});

it('[feature:materials.list] finds failed imports after the first cursor page', async () => {
  const world = docWorld();
  const first = world.materials[0]!;
  world.materials = Array.from({ length: 60 }, (_, i) => ({ ...first, id: 'item-' + i, title: 'Source ' + i,
    created_at: new Date(2025, 0, i + 1).toISOString(), status: i === 0 ? 'failed' : 'ready' }));
  const { fake } = renderKb({ world, prefs: { section: 'materials' } });
  fireEvent.click(await screen.findByTestId('all-materials'));
  const panel = within(await screen.findByRole('region', { name: 'All materials' }));
  await panel.findByRole('button', { name: 'Source 59' });
  fireEvent.change(panel.getByRole('combobox', { name: 'Status' }), { target: { value: 'failed' } });
  expect(await panel.findByRole('button', { name: 'Source 0' })).toBeVisible();
  expect(panel.getAllByRole('row')).toHaveLength(2);
  expect(fake.calls.some((c) => c.path === '/kb/materials' && c.query?.after_id === 'item-9')).toBe(true);
});

it('[feature:materials.list] opens the catalog from the rail and filters by folder, title and status', async () => {
  const world = docWorld();
  const failed = world.materials.find((row) => row.id === 'm-ce')!;
  failed.status = 'failed';
  renderKb({ world });
  const rail = within(await screen.findByRole('navigation', { name: 'Sections' }));
  fireEvent.click(rail.getByRole('button', { name: /^Materials/ }));
  const catalog = within(await screen.findByRole('region', { name: 'All materials' }));
  const side = within(screen.getByRole('region', { name: 'Materials' }));
  const title = within(screen.getByTestId('titlebar'));
  expect(title.getByRole('button', { name: 'Start recording' })).toBeVisible();
  expect(title.getByTestId('add-material')).toBeVisible();
  expect(side.queryByRole('grid', { name: 'Recent' })).toBeNull();
  const input = await side.findByRole('searchbox', { name: 'Search materials' });
  expect(side.getByRole('button', { name: 'Failed' })).toHaveTextContent('Failed2');
  expect(side.getByTestId('all-materials')).toHaveAttribute('aria-current', 'true');
  fireEvent.click(side.getByRole('button', { name: /^Machine learning/ }));
  expect(await catalog.findByRole('heading', { name: 'Machine learning' })).toBeVisible();
  fireEvent.change(input, { target: { value: 'cross' } });
  expect(await catalog.findByRole('button', { name: /Cross-entropy/ })).toBeVisible();
  expect(catalog.getAllByRole('row')).toHaveLength(2);
  fireEvent.click(side.getByRole('button', { name: 'Failed' }));
  expect(catalog.getByRole('combobox', { name: 'Status' })).toHaveValue('failed');
  fireEvent.click(rail.getByRole('button', { name: /^Chats/ }));
  expect(await screen.findByRole('region', { name: 'Chat' })).toBeVisible();
});
