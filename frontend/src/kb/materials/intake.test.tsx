import { expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { docWorld } from '../test/fakeBridge';
import { renderKb } from '../test/renderKb';

it('[feature:materials.add] chooses a PDF, tracks the background import and opens its result', async () => {
  const chooseMaterialFiles = vi.fn(async () => [{ path: '/notes/exam.pdf', name: 'exam.pdf', size: 2800 }]);
  const { services, fake } = renderKb({ world: docWorld(), bridge: { chooseMaterialFiles } });
  const add = await screen.findByTestId('add-material');
  await waitFor(() => expect(add).not.toHaveAttribute('aria-disabled'));
  fireEvent.click(add);
  const form = within(await screen.findByRole('dialog', { name: 'Add material' }));
  fireEvent.click(form.getByRole('button', { name: 'choose on the computer' }));
  expect(await form.findByText('exam.pdf')).toBeVisible();
  const submit = form.getByRole('button', { name: 'Add' });
  await waitFor(() => expect(submit).toBeEnabled());
  fireEvent.click(submit);
  const tray = within(await screen.findByRole('region', { name: 'Imports' }));
  await tray.findByText('Ready');
  fireEvent.click(tray.getByRole('button', { name: 'Hide details' }));
  expect(tray.queryByText('exam.pdf')).toBeNull();
  fireEvent.click(tray.getByRole('button', { name: 'Show details' }));
  fireEvent.click(tray.getByRole('button', { name: 'Open' }));
  expect(services.ui.getState().docMaterialId).toBeTruthy();
  fireEvent.click(tray.getByRole('button', { name: 'Close imports' }));
  expect(screen.queryByRole('region', { name: 'Imports' })).toBeNull();
  expect(fake.calls.some((c) => c.path === '/kb/materials/file' && c.method === 'POST')).toBe(true);
  expect(fake.calls.some((c) => c.path === '/kb/imports/active')).toBe(true);
});
