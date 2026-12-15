import type { Page } from 'playwright';
import { expect, readerTest, test } from './fixture';

async function topics(page: Page) {
  await page.locator('[data-rail=wiki]').click();
  await page.getByRole('tab', {name:'Topics',exact:true}).click();
  await expect(page.getByRole('tab', {name:'Topics'})).toHaveAttribute('aria-selected','true');
}

async function enterName(page: Page, action: string, name: string) {
  await page.getByRole('button', {name:action,exact:true}).click();
  const form = page.getByRole('dialog', {name:action});
  await form.getByRole('textbox').fill(name);
  await form.getByRole('button', {name:'Save'}).click();
  await expect(page.getByRole('heading', {name,exact:true})).toBeVisible();
}

test('J5 a new library can create, rename, merge and delete topics without empty tiles', async ({page}) => {
  await topics(page);
  await expect(page.getByText('No topics yet.')).toBeVisible();
  await enterName(page,'New topic','Light');
  await enterName(page,'Rename topic','Visible light');
  await page.getByRole('tab',{name:'Topics'}).click();
  await expect(page.locator('.m54-map button')).toHaveCount(0);
  await expect(page.getByRole('button',{name:'Visible light'})).toBeVisible();
  await enterName(page,'New topic','Colours');
  await page.getByRole('button',{name:'Merge topic'}).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('radio',{name:'Visible light'}).check();
  await dialog.getByRole('button',{name:'Merge'}).click();
  await expect(page.getByRole('heading',{name:'Visible light'})).toBeVisible();
  await page.getByRole('button',{name:'Delete topic'}).click();
  await dialog.getByRole('button',{name:'Delete'}).click();
  await expect(page.getByText('No topics yet.')).toBeVisible();
  await page.getByRole('tab',{name:/^All pages/}).click();
  await expect(page.locator('.wk-index')).toBeVisible();
});

readerTest('J5 a single assigned source makes a persistent, openable topic and subtopic', async ({page}) => {
  await topics(page);
  await enterName(page,'New topic','Waves');
  await enterName(page,'New subtopic','Signal');
  await page.getByRole('button',{name:'Add material'}).click();
  const picker = page.getByRole('dialog',{name:'Add material'});
  await picker.getByRole('searchbox').fill('Sample run 1');
  await picker.getByRole('radio',{name:'Sample run 1',exact:true}).check();
  await picker.getByRole('button',{name:'Move'}).click();
  await expect(picker).toHaveCount(0);
  await expect(page.getByRole('button',{name:'Sample run 1',exact:true})).toBeVisible();
  await page.getByRole('tab',{name:'Topics'}).click();
  const tile = page.locator('.m54-map button');
  await expect(tile).toHaveCount(1);
  await expect(tile.locator('small')).toHaveText('1');
  await tile.click();
  await expect(page.getByRole('heading',{name:'Waves'})).toBeVisible();
  await tile.click();
  await expect(page.getByRole('heading',{name:'Signal'})).toBeVisible();
  await page.getByRole('button',{name:'Sample run 1',exact:true}).click();
  await expect(page.locator('[data-rail=materials]')).toHaveAttribute('aria-current','page');
});
