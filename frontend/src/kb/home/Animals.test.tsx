import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it } from 'vitest';
import { renderKb, storedPrefs } from '../test/renderKb';

it('[feature:home.animals] keeps a chosen kind, size and count and turns the sheet off', async () => {
  const user = userEvent.setup();
  renderKb({ prefs: { motion: 'off' } });
  await user.click(await screen.findByRole('button', { name: 'Animals' }));
  await user.click(await screen.findByRole('button', { name: 'Cranes' }));
  await user.click(screen.getByRole('radio', { name: 'Few' }));
  await user.click(screen.getByRole('radio', { name: 'S' }));
  expect(document.querySelectorAll('[data-animal="Cranes"]')).toHaveLength(4);
  expect(document.querySelector('[data-animal="Koi"]')).toBeNull();
  await user.click(screen.getByRole('switch', { name: 'Animals on the home screen' }));
  expect(document.querySelector('.kb-animals')).toBeNull();
  expect(storedPrefs()).toMatchObject({ animals: false, species: 'Cranes', animalSize: 'S', animalCount: 'Few' });
});
