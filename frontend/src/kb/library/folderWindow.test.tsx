import { expect, it } from 'vitest';
import { act, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderKb } from '../test/renderKb';
import { baseWorld } from '../test/fakeBridge';

it('replaces folder rows, retains the last page on refresh, and returns to page one', async () => {
  const world = baseWorld();
  const m = world.materials[0]!;
  world.materials = Array.from({ length: 101 }, (_, i) => ({ ...m, id: `f-${String(i).padStart(3, '0')}`, title: `Folder item ${i}` }));
  const { services } = renderKb({ world, prefs: { section: 'materials' } });
  await screen.findByRole('button', { name: 'All materials · 101' });
  await act(() => services.library.getState().openFolder(m.folder_id));
  const page = () => within(screen.getByRole('navigation', { name: 'Folder materials pages' }));
  const user = userEvent.setup();
  await user.click(page().getByRole('button', { name: 'Next page' }));
  expect(services.library.getState().folderMaterials.length).toBe(50);
  await user.click(page().getByRole('button', { name: 'Next page' }));
  await screen.findByRole('button', { name: 'Folder item 0' });
  expect(page().getByRole('button', { name: 'Next page' })).toBeDisabled();
  await act(() => services.library.getState().loadContent());
  expect(services.library.getState().folderMaterials.map((x) => x.id)).toEqual(['f-000']);
  await user.click(page().getByRole('button', { name: 'Previous page' }));
  await user.click(page().getByRole('button', { name: 'Previous page' }));
  await screen.findByRole('button', { name: 'Folder item 100' });
});
