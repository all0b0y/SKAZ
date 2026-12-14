import { expect } from '@playwright/test';
import type { Page } from '@playwright/test';

/** Finish the full tour in a fresh isolated profile, leaving both providers unconfigured. */
export async function createSmokeLibrary(page: Page) {
  const dialog = page.getByRole('dialog', { name: 'Welcome to SKAZ' });
  const button = (name: string) => dialog.getByRole('button', { name, exact: true });
  await expect(dialog).toBeVisible({ timeout: 30_000 });
  await button('Show me how').click();
  await button('Next').click();
  await button('Skip').click();
  await button('Create library').click();
  await expect(dialog.getByRole('heading', { name: 'How should speech be recognised?' })).toBeVisible();
  await button('Skip').click();
  await expect(dialog.getByRole('heading', { name: 'Ready to start' })).toBeVisible();
  await button('Open SKAZ').click();
  await expect(dialog).toHaveCount(0);
}
