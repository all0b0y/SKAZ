import { expect, it } from 'vitest';
import { fireEvent, screen, within } from '@testing-library/react';
import { baseWorld } from '../test/fixtures';
import { renderKb } from '../test/renderKb';

it('finds a publication outside the first unfiltered page and pages unknown dates to the very end', async () => {
  const world = baseWorld();
  const template = world.materials[0]!;
  world.materials = Array.from({ length: 122 }, (_, i) => ({ ...template, id: `pub-${String(i).padStart(3, '0')}`, title: `Source ${i}`, created_at: '2025-08-01' }));
  Object.assign(world, { publicationYears: { 'pub-000': new Date().getFullYear() } });
  const { fake } = renderKb({ world, prefs: { section: 'materials' } });
  fireEvent.click(await screen.findByRole('button', { name: 'All materials · 122' }));
  const panel = within(await screen.findByRole('region', { name: 'All materials' }));
  await panel.findByRole('button', {name: 'Source 121'});
  expect(fake.calls.some((q) => q.path.includes('publication-index'))).toBe(false);
  fireEvent.click(panel.getByRole('button', { name: /Any time/ }));
  fireEvent.click(await screen.findByRole('menuitem', {name: /Last 3 years/}));
  const apart = within(await panel.findByRole('region', {name:'Publication date unknown'}));
  expect(await panel.findByRole('button', {name:'Source 0'})).toBeEnabled();
  expect(apart.getByRole('heading')).toHaveTextContent('121');
  expect(apart.getAllByRole('listitem')).toHaveLength(50);
  fireEvent.click(apart.getByRole('button', {name:'Next page'})); await apart.findByRole('button', {name:'Source 71'});
  fireEvent.click(apart.getByRole('button', {name:'Next page'})); await apart.findByRole('button', {name:'Source 1'});
  expect(apart.getAllByRole('listitem')).toHaveLength(21);
  expect(apart.getByRole('button', {name:'Next page'})).toBeDisabled();
  expect(fake.calls.some((q) => q.path === '/kb/materials/by-publication')).toBe(false);
});
