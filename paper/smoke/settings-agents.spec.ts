import { chatTest as test, expect } from './fixture';

// The shared isolated chat fixture supplies two illustrative BB models per engine.
// Picker preferences still persist through the normal, temporary library backend.
test('Picker visibility, provider menus and search with the simulated BB catalogue',async ({page})=>{
  const settings = page.locator('.kb-rail [data-rail=settings]');
  await settings.click();
  const provider = page.locator('#set-body [data-row=pv-openai]');
  const open = provider.locator('.s51-p__l');
  const menu = provider.getByRole('button',{name:'More for OpenAI'});
  const model = page.locator('#s51-pvs').getByRole('switch',{name:'Paper Second in the picker'});
  const toggle = provider.getByRole('switch');
  await expect(provider.locator('.s51-n')).toHaveText('2/2');
  await open.click();
  await model.click();
  await expect(provider.locator('.s51-n')).toHaveText('1/2');
  await open.click();
  await menu.click();
  await page.getByRole('menuitem',{name:/Models/}).click();
  await expect(model).toHaveAttribute('aria-checked','false');
  await model.click();
  await expect(provider.locator('.s51-n')).toHaveText('2/2');
  await menu.click();
  await page.getByRole('menuitem',{name:/Account/}).click();
  await page.getByRole('dialog').getByRole('button',{name:'Not now'}).click();
  await menu.click();
  await page.getByRole('menuitem',{name:/Remove/}).click();
  await expect(page.getByRole('dialog').getByRole('button',{name:'Remove',exact:true})).toBeDisabled();
  await page.getByRole('dialog').getByRole('button',{name:'Hide it instead'}).click();
  const hidden = page.locator('.s51-fold');
  await expect(hidden).toContainText('Hidden · 1');
  await page.getByRole('button',{name:'Undo',exact:true}).click();
  await expect(toggle).toHaveAttribute('aria-checked','true');
  await toggle.click();
  await expect(hidden).toContainText('Hidden · 1');
  await page.locator('#set-nav [data-v=models]').click();
  await page.locator('#set-body [data-row=picker-models]').getByRole('button').click();
  await expect(hidden).toHaveAttribute('data-hl','');
  const search = page.locator('#s51-q');
  await search.fill('paper-second');
  await expect(page.locator('.s51-found')).toContainText('hidden providers included');
  await expect(toggle).toHaveAttribute('aria-checked','false');
  await search.clear();
  await hidden.click();
  await menu.click();
  await page.getByRole('menuitem',{name:/Show in the picker/}).click();
  await expect(hidden).toHaveCount(0);
  await expect(toggle).toHaveAttribute('aria-checked','true');
});
