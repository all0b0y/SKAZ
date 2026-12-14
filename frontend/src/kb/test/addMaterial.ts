import { expect } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import type { UserEvent } from '@testing-library/user-event';

async function addDialog() {
  return within(await screen.findByRole('dialog', { name: 'Add to the message' }));
}

/** The native picker stages files. Only the confirmation adds them to Materials. */
export async function chooseMaterial(user: UserEvent) {
  await user.click(screen.getByRole('button', { name: 'Add files or reference' }));
  const dialog = await addDialog();
  await user.click(dialog.getByRole('tab', { name: 'New material' }));
  await user.click(dialog.getByRole('button', { name: /^Drop files here, or choose them/ }));
}

export async function addMaterial(user: UserEvent) {
  const dialog = await addDialog();
  const add = dialog.getByRole('button', { name: 'Add and reference' });
  await waitFor(() => expect(add).toBeEnabled());
  await user.click(add);
}
