import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it } from 'vitest';
import { docWorld } from '../test/fakeBridge';
import { renderKb } from '../test/renderKb';

it('[feature:wiki.deck] chooses sources with @, previews the actual count and saves those cards', async () => {
  const user = userEvent.setup();
  const { fake } = renderKb({ world: docWorld(), prefs: { section: 'study' } });
  await user.click(await screen.findByRole('button', { name: 'New deck' }));
  const modal = within(await screen.findByRole('dialog', { name: 'New deck' }));
  const input = modal.getByRole('textbox', { name: 'Add a source' });
  await user.type(input, '@Entropy');
  await user.click(await modal.findByRole('option', { name: /^Entropy\s*concept/i }));
  expect(modal.getByRole('textbox', { name: 'Deck name' })).toHaveValue('Entropy');
  await user.click(modal.getByRole('button', { name: 'Remove Entropy' }));
  expect(modal.getByRole('button', { name: 'Make 20 cards' })).toBeDisabled();
  await user.type(input, '@Entropy');
  await modal.findByRole('option', { name: /^Entropy\s*concept/i });
  await user.keyboard('{Enter}');
  await user.click(modal.getByRole('radio', { name: 'As many as it needs' }));
  await user.click(modal.getByRole('radio', { name: 'Fill the gap' }));
  await user.type(modal.getByRole('textbox', { name: 'Deck name' }), ' review');
  const preview = within(modal.getByRole('complementary', { name: 'Preview' }));
  const rows = await preview.findAllByRole('article');
  expect(rows[0]).toHaveTextContent('____');
  const label = rows.length + (rows.length === 1 ? ' card' : ' cards');
  expect(preview.getByText(label)).toBeVisible();
  await user.click(modal.getByRole('button', { name: 'Make ' + label }));
  expect(await screen.findByRole('heading', { name: 'Entropy review' })).toBeVisible();
  expect(fake.calls.find((c) => c.path === '/kb/study/decks')?.body).toEqual({
    kind: 'cloze', sources: ['p-entropy'], count: null, title: 'Entropy review',
  });
});

it('[feature:materials.cards] starts a deck with just the open material', async () => {
  const user = userEvent.setup();
  const { services, fake } = renderKb({ world: docWorld() });
  await screen.findByRole('navigation', { name: 'Sections' });
  act(() => services.ui.getState().openDocument({ type: 'material', id: 'm-lec8' }));
  await user.click(await screen.findByRole('button', { name: 'Make cards' }));
  const modal = within(await screen.findByRole('dialog', { name: 'New deck' }));
  expect(modal.getByRole('button', { name: /Remove Lecture 8/ })).toBeVisible();
  await user.click(modal.getByRole('radio', { name: '10' }));
  await user.click(modal.getByRole('radio', { name: 'Both' }));
  await waitFor(() => expect(modal.getByRole('button', { name: /^Make \d+ cards?$/ })).toBeEnabled());
  await user.click(modal.getByRole('button', { name: /^Make \d+ cards?$/ }));
  await waitFor(() => expect(fake.calls.find((c) => c.path === '/kb/study/decks')?.body).toMatchObject({
    kind: 'mix', sources: ['m-lec8'], count: 10,
  }));
});
