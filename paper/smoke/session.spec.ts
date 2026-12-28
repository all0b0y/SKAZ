import type { Page } from 'playwright';
import { expect, studyTest, test } from './fixture';
import { openSettings } from './navigate';

async function settings(page:Page, tab: string) {
  await openSettings(page);
  await page.locator('#set-nav [data-v="'+tab+'"]').click();
}

studyTest('Reopen last tabs restores the open article only in its library and respects Off', async ({page}) => {
  const title = 'Botany notebook';
  const open = async () => {
    await page.locator('[data-rail=materials]').click();
    await page.locator('.mt-row').filter({hasText:title}).press('Control+Enter');
    await expect(page.locator('.rdr-title')).toHaveText(title);
  };
  await open();
  await page.reload();
  await expect(page.locator('.rdr-title')).toHaveText(title);
  await page.evaluate(() => {
    const key = 'paper.openMaterial';
    localStorage.setItem(key, 'another-library:' + localStorage.getItem(key)?.split(':').at(-1));
  });
  await page.reload();
  await expect(page.locator('.cmp--home')).toBeVisible();
  await settings(page,'window');
  await page.locator('#set-body [data-row=win-restore]').getByRole('switch').click();
  await open();
  await page.reload();
  await expect(page.locator('.cmp--home')).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem('paper.openMaterial'))).toBeNull();
});

async function add(page: Page, note: string) {
  await page.keyboard.press('Control+i');
  const box = page.getByLabel('Link or any text');
  await box.fill(note);
  await box.press('Enter');
  const toWiki = page.getByRole('switch', {name:'Add to wiki after reading'});
  if (await toWiki.isChecked()) {await toWiki.click();}
  await page.locator('[data-act=ai-add]').click();
  await expect(page.locator('.toast')).toContainText('1 material added');
  await expect(page.locator('.toast')).toHaveCount(0, {timeout: 15_000});
}

test('Subtle signals completed imports, Off and live capture suppress cues', async ({page}) => {
  await page.evaluate(async () => {
    const prefs=await window.skaz.request({method:'PUT',path:'/kb/settings/speech',body:{provider:'local_whisper',cloud_consent:false}});
    if(!prefs.ok){throw new Error(prefs.detail);}
    const audio = new AudioContext();
    const silent = audio.createMediaStreamDestination();
    await audio.resume();
    navigator.mediaDevices.getUserMedia = async () => silent.stream.clone();
    navigator.mediaDevices.getDisplayMedia = async () => silent.stream.clone();
    const start = OscillatorNode.prototype.start;
    OscillatorNode.prototype.start = function(at) {
      document.body.dataset.cues = String(Number(document.body.dataset.cues ?? 0)+1);
      start.call(this,at);
    };
  });
  await page.locator('[data-rail=materials]').click();
  const body = page.locator('body');
  await add(page, 'Short field note');
  await expect(body).toHaveAttribute('data-cues','1');
  const rec=page.locator('.kb-rec');
  await rec.getByRole('button',{name:'Record',exact:true}).click();
  await page.locator('.recp [data-act=rec-start]').click();
  await expect(rec).toHaveAttribute('data-state','on');
  await expect(rec.locator('.rec-clock')).not.toHaveText('00:00');
  await add(page, 'Second field note');
  await expect(body).toHaveAttribute('data-cues','1');
  await rec.getByRole('button',{name:'Stop and save'}).click();
  await expect(rec).toHaveAttribute('data-state','idle');
  await settings(page,'look');
  const choices = page.locator('#set-body [data-row=sounds]');
  await choices.getByRole('radio',{name:'Off'}).click();
  await add(page, 'Silent field note');
  await expect(body).toHaveAttribute('data-cues','1');
  await choices.getByRole('radio',{name:'Subtle'}).click();
  await add(page, 'Last field note');
  await expect(body).toHaveAttribute('data-cues','2');
});
