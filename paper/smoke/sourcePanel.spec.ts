import { CHANNELS } from '../../electron/channels';
import type { BridgeRequest, KbCitation } from '../src/types';
import { chatTest as test, expect } from './fixture';

test('D2 switches documents and cited pages separately, restores the list and retries a poor page', async ({page,app}) => {
  await page.setViewportSize({width:1499,height:800});
  const title = 'Reading seminar — ' + 'a long title for the printed paper '.repeat(8).trim();
  await app.evaluate((_electron,title) => {
    const add = globalThis.paperChatHarness.addCitations;
    if (!add) {throw new Error('Missing citation harness');}
    for (const n of [73,12,73]) {
      const row:KbCitation = {material_id:'report',material_title:title,available:true,seg:n,page:n,
        start_ms:null,end_ms:null,year:2026,quote:n === 73 ? 'twin absences are real' : 'originalpassage'};
      add(row,row);
    }
  },title);
  await page.locator('.sd-list').getByText('Reading notes').click();
  const opener = page.locator('.turn.is-last button.kb-cite[data-material="report"][data-seg="73"]').first();
  await expect(opener).toBeVisible();

  // Only simulate local PDF and OCR responses in this disposable test process.
  await app.evaluate(({ipcMain},{channel,title}) => {
    ipcMain.removeHandler(channel);
    let attempts = 0;
    const ok = {ok:true,status:200};
    ipcMain.handle(channel, (_event, input:BridgeRequest) => {
      if (input.path.endsWith('/passage')) {
        const seg = Number(input.query?.seg);
        const text = seg === 73 ? 'The twin absences are real. ' + 'Context. '.repeat(600)
          : seg === 12 ? 'Theoriginalpassagewasreadwithoutspaces' : 'Reference passage for the reading seminar.';
        return {...ok,data:{title:seg === 1 ? 'Seminar notes' : title,illustrated:true,poorly_read:seg === 12,
          fragments:[{id:'fragment',seg,page:seg === 1 ? null : seg,text}]}};
      }
      if (input.path === '/kb/materials/report/pages/12') {
        return {...ok,data:{page:12,width:1,height:1,image:'data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs='}};
      }
      if (input.path === '/kb/materials/report/pages/12/read' && input.method === 'POST') {
        if (++attempts === 1) {return {ok:false,status:503,detail:'Reading is unavailable.'};}
        return {...ok,data:{page:12,text:'The original passage was read again.',poorly_read:false}};
      }
      return {ok:false,status:404,detail:'Outside the offline source fixture'};
    });
  },{channel:CHANNELS.request,title});

  const shell = page.locator('.kb-app');
  const sheet = page.locator('.kb-aside__sheet');
  const mark = sheet.locator('.s54-txt .is-cited mark');
  const pages = sheet.locator('.s54-pages button');
  await opener.click();
  await expect(shell).toHaveAttribute('data-side','closed');
  await expect(sheet.locator('.where')).toHaveText('Source 2 of 3');
  await expect(sheet.locator('h2')).toHaveText(title);
  await expect(sheet.locator('.s54-p__by')).toHaveText('2026 · cited on 2 pages');
  await expect(sheet.locator('h2')).toHaveCSS('-webkit-line-clamp','3');
  await expect(sheet.locator('.s54-p')).toHaveCSS('padding-left','26px');
  await expect(sheet.locator('.s54-p')).toHaveCSS('padding-right','26px');
  await expect(pages).toHaveText(['12','73']);
  await expect(pages.last()).toHaveAttribute('aria-current','true');
  await expect(mark).toHaveText('twin absences are real');
  await expect(mark).not.toHaveCSS('background-color','rgb(255, 255, 0)');
  await expect(sheet.getByText('Open at page 73')).toBeVisible();
  await expect.poll(() => sheet.locator('.s54-txt').evaluate(el => el.scrollHeight > el.clientHeight)).toBe(true);
  await page.setViewportSize({width:1500,height:800});
  await expect(shell).toHaveAttribute('data-side','open');
  await page.setViewportSize({width:1499,height:800});
  await expect(shell).toHaveAttribute('data-side','closed');
  await sheet.getByLabel('Next source').click();
  await expect(sheet.locator('.where')).toHaveText('Source 1 of 3');
  await expect(sheet.locator('h2')).toHaveText('Seminar notes');
  await sheet.getByLabel('Previous source').click();
  await expect(pages.last()).toHaveAttribute('aria-current','true');
  await pages.last().press('ArrowLeft');
  await expect(pages.first()).toBeFocused();
  await expect(sheet.getByRole('img',{name:'Original · p. 12'})).toBeVisible();
  const retry = sheet.getByText('Read the page again');
  await retry.click();
  await expect(sheet.getByRole('alert')).toContainText('Reading is unavailable.');
  await retry.click();
  await expect(mark).toHaveText('original passage');
  await expect(sheet.locator('.s54-txt')).toContainText('was read again.');
  await sheet.getByLabel('Copy quote').click();
  await expect.poll(() => app.evaluate(() => {
    const root:object = globalThis;
    return 'paperCopied' in root && root.paperCopied;
  })).toBe('original passage');
  await page.keyboard.press('Escape');
  await expect(shell).toHaveAttribute('data-side','open');
  await expect(opener).toBeFocused();
  await page.setViewportSize({width:1500,height:800});
  await page.locator('[data-act=side-toggle]').click();
  await expect(shell).toHaveAttribute('data-side','closed');
  await opener.click();
  await page.setViewportSize({width:1499,height:800});
  await expect(shell).toHaveAttribute('data-side','closed');
  await page.setViewportSize({width:1500,height:800});
  await expect(shell).toHaveAttribute('data-side','closed');
  await sheet.getByLabel('Close',{exact:true}).click();
  await expect(opener).toBeFocused();
  await expect(shell).toHaveAttribute('data-side','closed');
});
