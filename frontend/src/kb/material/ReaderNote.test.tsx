import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it } from 'vitest';
import { renderKb } from '../test/renderKb';
import { docWorld } from '../test/fakeBridge';

it('[feature:reader.note] discards the first draft, then saves and opens a separate edited note', async () => {
  const user = userEvent.setup();
  const world = docWorld();
  const count = world.pages.length;
  const app = renderKb({ world });
  await screen.findByRole('navigation', { name: 'Sections' });
  act(() => app.services.ui.getState().openDocument({ type: 'material', id: 'm-tb' }));
  const button = await screen.findByRole('button', { name: 'Create note' });
  await user.click(button);
  await screen.findByText(/Draft ready/);
  expect(app.fake.world.pages).toHaveLength(count);
  await user.click(screen.getByText('Discard'));
  await waitFor(() => expect(app.fake.world.noteDrafts).toEqual({}));
  await user.click(button);
  await screen.findByText(/Draft ready/);
  const dialog = within(screen.getByRole('dialog', { name: 'New note from this material' }));
  for (const [name, value] of [['Title', 'A summary'], ['Note', 'My words']] as const) {
    const field = dialog.getByRole('textbox', { name });
    await user.clear(field);
    await user.type(field, value);
  }
  await user.click(dialog.getByText('Save note'));
  expect(await screen.findByText('Saved as a note')).toBeInTheDocument();
  expect(app.fake.world.pages.at(-1)).toMatchObject({ title: 'A summary', kind: 'note', sources: ['m-tb'],
    blocks: [{ owner: 'user', text: 'My words' }] });
  await user.click(screen.getByRole('button', { name: 'Open' }));
  expect(await screen.findByText('My words')).toBeInTheDocument();
});
