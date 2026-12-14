import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

/** Keep provider discovery in a fresh home. Registry retries can outlive
 * the Electron process and hold the Playwright connection open on exit. */
export async function offlineProviderEnv() {
  const home = test.info().outputPath('home');
  await mkdir(home, { recursive: true });
  await writeFile(join(home, '.npmrc'), 'offline=true\n');
  return { HOME: home, CFFIXED_USER_HOME: home, PATH: '/usr/bin:/bin:/usr/sbin:/sbin', SHELL: '/usr/bin/false' };
}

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
