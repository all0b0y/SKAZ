import { readFile, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Page } from 'playwright';
import type { KbGraphEntries, KbGraphMe } from '../src/types';
import { expect, test } from './fixture';
import { openSettings } from './navigate';

async function inspectMe(page:Page, expected:'ready'|'recovery_required') {
  await test.step('Read the actual Me status over the desktop bridge',async()=>{
    const status=await page.evaluate(async()=>{
      const result=await window.skaz.request<KbGraphMe>({method:'GET',path:'/kb/me'});
      return result.ok?result.data.status:result.status;
    });
    expect(status).toBe(expected);
  });
}

test('ME Graph compares both editors, preserves the draft and restores only the selected revision', async ({page})=>{
  await inspectMe(page,'ready');
  await openSettings(page);
  await page.locator('#set-nav [data-v="me"]').click();
  const body=page.locator('#set-body');
  const action=(name:string)=>body.getByRole('button',{name,exact:true});
  await action('Add').press('Enter');
  const added=body.getByLabel('New entry');
  await expect(added).toBeFocused();
  await added.fill('Explain the assumptions first.');
  await action('Save').press('Enter');
  const row=body.locator('.s51-me__l').filter({hasText:'assumptions'});
  await row.press('Enter');
  await action('Edit').press('Enter');
  const field=body.getByLabel('Edit entry');
  await field.fill('List the assumptions first.');
  // A second writer uses the public bridge and the same persisted vault.
  await page.evaluate(async()=>{
    const list=await window.skaz.request<KbGraphEntries>({method:'GET',path:'/kb/me/entries'});
    if(!list.ok || list.data.entries.length!==1){throw new Error('Expected a fresh test profile.');}
    const entry=list.data.entries[0]!;
    const result=await window.skaz.request({method:'PATCH',path:'/kb/me/entries/'+entry.id,
      body:{text:'Check the assumptions first.',area:'chat',expected_revision:entry.revision}});
    if(!result.ok){throw new Error('The other writer could not save.');}
  });
  await action('Save').press('Enter');
  await expect(body.getByRole('alert')).toContainText('Check the assumptions first.');
  await expect(field).toHaveValue('List the assumptions first.');
  await action('Save').press('Enter');
  await expect(row).toContainText('List the assumptions');
  await row.press('Enter');
  await action('History').press('Enter');
  const history=body.locator('.s51-me__h');
  await expect(history.getByRole('listitem')).toHaveCount(3);
  await history.getByRole('listitem').filter({hasText:'Check the assumptions'}).getByRole('button',{name:'Restore'}).press('Enter');
  await expect(history).toHaveCount(0);
  await expect(row).toContainText('Check the assumptions');
  await action('Add').press('Enter');
  await added.press('Escape');
  await expect(action('Add')).toBeFocused();
});

test('ME Graph offers retry and a separate keyboard-confirmed reset after a vault read failure',async ({page,dir})=>{
  const path=join(dir,'data','secrets','me-graph.enc');
  if (!dir.startsWith(join(await realpath(tmpdir()),'skaz-paper-')) || await realpath(path)!==path) {
    throw new Error('Only the newly created smoke profile may be used.');
  }
  const fixture='Unreadable test fixture';
  await writeFile(path,fixture);
  await inspectMe(page,'recovery_required');
  await openSettings(page);
  await page.locator('#set-nav [data-v="me"]').click();
  const body=page.locator('#set-body');
  await expect(body.getByRole('switch',{name:'Search earlier chats'})).toBeEnabled();
  await expect(body.getByRole('button',{name:'Try again'})).toBeEnabled();
  const reset=body.getByRole('button',{name:/start over/i});
  await reset.press('Enter');
  const dialog=page.getByRole('dialog',{name:'Erase Me data?'});
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(reset).toBeFocused();
  expect(await readFile(path,'utf8')).toBe(fixture);
  await reset.press('Enter');
  await page.keyboard.press('Tab');
  await expect(dialog.getByRole('button',{name:'Cancel'})).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(dialog.getByRole('button',{name:'Erase'})).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(dialog).toHaveCount(0);
  for (const name of ['Use Me in chats','Use personal facts','Learn from Chat','Learn from Study']) {
    await expect(body.getByRole('switch',{name})).toHaveAttribute('aria-checked','false');
  }
  await expect(body.getByText('No patterns saved.')).toBeVisible();
});
