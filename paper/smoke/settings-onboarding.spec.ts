import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { expect, onboardingTest as test } from './fixture';
import { openSettings } from './navigate';

async function state(page:Page) {
  return page.evaluate(async () => {
    const response = await window.skaz.request<{ state:string;root:string|null }>({method:'GET',path:'/kb/library'});
    if (!response.ok) {throw new Error(response.detail);}
    return response.data;
  });
}

test('Welcome, full tour, change folder and only connect on Start',async ({page, app, dir})=>{
  const welcome = page.getByRole('dialog',{name:'Getting started'});
  const selected = join(dir,'Documents','onboarding-library');
  await mkdir(selected);
  await app.evaluate(({dialog}, path) => {
    dialog.showOpenDialog = async () => ({canceled:false, filePaths:[path]});
  }, selected);
  await welcome.getByRole('button',{name:/Show me how/}).click();
  await expect(welcome.locator('.o50-step')).toHaveAttribute('data-k','ask');
  await welcome.getByRole('button',{name:'Answer language'}).click();
  await page.getByRole('option',{name:'English'}).click();
  await expect(welcome.getByRole('button',{name:'Answer language'})).toHaveText('English');
  await welcome.getByRole('button',{name:'Next'}).click();
  await expect(welcome.locator('.o50-step')).toHaveAttribute('data-k','agent');
  await welcome.getByRole('tab',{name:/Your sources/}).click();
  await welcome.getByRole('button',{name:'Change'}).click();
  await expect(welcome.locator('.set-path')).toHaveAttribute('title',selected);
  await welcome.getByRole('button',{name:'Next'}).click();
  await expect(welcome.locator('#o50-cards')).toHaveText(/^\d+$/);
  const old = Number(await welcome.locator('#o50-cards').textContent());
  await welcome.getByRole('button',{name:'More'}).click();
  await expect(welcome.locator('#o50-cards')).toHaveText(String(old+5));
  await welcome.getByRole('button',{name:'Next'}).click();
  await expect(welcome.locator('.o50-sum')).toContainText((old+5)+' new cards');
  await expect(welcome.locator('.o50-sum')).toContainText(selected);
  await expect(welcome.locator('.o50-sum')).toContainText('answers English');
  expect((await state(page)).state).toBe('not_configured');
  await welcome.getByRole('button',{name:'Back'}).click();
  await page.keyboard.press('ArrowRight');
  await welcome.getByRole('button',{name:'Start using SKAZ'}).click();
  await expect(welcome).toHaveCount(0);
  const result = await state(page);
  expect(result.state).toBe('ready');
  expect(result.root).toMatch(/onboarding-library/);
  await openSettings(page);
  await page.locator('#set-nav [data-v=wiki]').click();
  await expect(page.locator('#set-cards')).toHaveText(String(old+5));
});

test('Sign-in shortcut and Escape keep library confirmation pending',async ({page})=>{
  const welcome = page.getByRole('dialog',{name:'Getting started'});
  await welcome.getByRole('button',{name:/just sign in/}).click();
  await expect(welcome.getByRole('tab')).toHaveCount(2);
  await expect(welcome.locator('.o50-step')).toHaveAttribute('data-k','agent');
  await page.keyboard.press('Escape');
  await expect(welcome.getByRole('button',{name:'Start using SKAZ'})).toBeEnabled();
  expect((await state(page)).state).toBe('not_configured');
  await page.keyboard.press('ArrowLeft');
  await expect(welcome.locator('.o50-step')).toHaveAttribute('data-k','agent');
  await welcome.getByRole('button',{name:'Skip the tour'}).click();
  await expect(welcome.locator('.o50-sum')).toBeVisible();
  expect((await state(page)).state).toBe('not_configured');
});
