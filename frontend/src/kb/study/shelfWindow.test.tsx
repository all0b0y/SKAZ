import { expect, it } from 'vitest';
import { fireEvent, screen, within } from '@testing-library/react';
import { renderKb } from '../test/renderKb';
import { studyWorld } from '../test/fixtures';

it('pages decks independently and does not fetch the closed archive', async () => {
  const world = studyWorld();
  const deck = world.pages.find((p) => p.kind === 'deck')!;
  world.pages = Array.from({ length: 101 }, (_, i) => ({ ...deck, id: `deck-${i}`, title: `Deck ${String(i).padStart(3, '0')}` }));
  const { fake } = renderKb({ world, prefs: { section: 'study' } });
  await screen.findByRole('button', { name: 'Deck 000' });
  const rows = () => within(screen.getByRole('list', { name: 'decks' })).getAllByRole('listitem');
  expect(rows()).toHaveLength(50);
  const next = () => within(screen.getByRole('navigation', { name: 'Decks pages' })).getByRole('button', { name: 'Next page' });
  fireEvent.click(next()); await screen.findByRole('button', { name: 'Deck 050' });
  fireEvent.click(next()); await screen.findByRole('button', { name: 'Deck 100' });
  expect(rows()).toHaveLength(1); expect(next()).toBeDisabled();
  expect(fake.calls.some((c) => c.path === '/kb/study-library' || c.query?.section === 'archived')).toBe(false);
});
