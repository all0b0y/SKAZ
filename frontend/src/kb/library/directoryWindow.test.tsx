import { expect, it } from 'vitest';
import { fireEvent, screen, within } from '@testing-library/react';
import { baseWorld } from '../test/fixtures';
import { renderKb } from '../test/renderKb';

it('keeps folders bounded, opens the last folder and filters the full catalog by it', async () => {
  const world = baseWorld();
  const inbox = world.folders.find((f) => f.system)!;
  world.folders = [inbox, ...Array.from({ length: 103 }, (_, i) => ({ ...inbox, system: false, id: `dir-${i}`, name: `Directory ${String(i).padStart(3, '0')}` }))];
  world.materials = [{ ...world.materials[0]!, folder_id: 'dir-102', title: 'Last folder source' }];
  const { services, fake } = renderKb({ world, prefs: { section: 'materials' } });
  const folderRows = () => within(screen.getByRole('list', { name: 'Folders' })).getAllByRole('listitem');
  await screen.findByRole('button', { name: 'All materials · 1' });
  expect(folderRows()).toHaveLength(50);
  const next = () => fireEvent.click(within(screen.getByRole('navigation', { name: 'Folders pages' })).getByRole('button', { name: 'Next page' }));
  next(); await screen.findByRole('button', { name: /^Directory 049/ });
  next(); fireEvent.click(await screen.findByRole('button', { name: /^Directory 102/ }));
  await screen.findByRole('heading', { name: 'Directory 102' });
  expect(await screen.findByRole('button', { name: 'Last folder source' })).toBeEnabled();
  expect(services.library.getState().folders.length).toBeLessThanOrEqual(50);
  expect(fake.calls.filter((c) => c.path === '/kb/folders' && c.method === 'GET').every((c) => Number(c.query?.limit) <= 51)).toBe(true);
});
