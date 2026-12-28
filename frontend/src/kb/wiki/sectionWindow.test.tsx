import { expect, it } from 'vitest';
import { fireEvent, screen, within } from '@testing-library/react';
import { renderKb } from '../test/renderKb';
import { docWorld } from '../test/fakeBridge';

it('opens only the requested Wiki sections and replaces each page through the last row', async () => {
  const world = docWorld();
  const template = world.pages[0]!;
  world.pages = Array.from({ length: 203 }, (_, i) => ({ ...template, kind: i < 103 ? 'concept' : 'note', id: `pg-${i}`, title: `Entry ${String(i).padStart(4, '0')}` }));
  const { fake } = renderKb({ world, prefs: { section: 'wiki' } });
  const side = within(await screen.findByRole('region', { name: 'Wiki' }));
  const grid = () => within(side.getByRole('grid', { name: 'Concepts' }));
  await side.findByRole('button', { name: 'Entry 0000' });
  expect(grid().getAllByRole('row')).toHaveLength(50);
  expect(fake.calls.some((c) => c.path === '/kb/wiki/pages')).toBe(false);
  expect(fake.calls.some((c) => c.path === '/kb/wiki/catalog' && c.query?.kind === 'note')).toBe(false);
  const nav = () => within(side.getByRole('navigation', { name: 'Concepts pages' }));
  for (const [first, count] of [['Entry 0050', 50], ['Entry 0100', 3]] as const) {
    fireEvent.click(nav().getByRole('button', { name: 'Next page' }));
    await side.findByRole('button', { name: first });
    expect(grid().getAllByRole('row')).toHaveLength(count);
  }
  expect(nav().getByRole('button', { name: 'Next page' })).toBeDisabled();
  fireEvent.click(grid().getByRole('button', { name: 'Entry 0102' }));
  expect(await screen.findByRole('heading', { name: 'Entry 0102' })).toBeInTheDocument();
  fireEvent.click(nav().getByRole('button', { name: 'Previous page' }));
  await side.findByRole('button', { name: 'Entry 0050' });
  fireEvent.click(side.getByRole('button', { name: /^Notes/ }));
  await side.findByRole('button', { name: 'Entry 0103' });
  expect(within(side.getByRole('grid', { name: 'Notes' })).getAllByRole('row')).toHaveLength(50);
});
