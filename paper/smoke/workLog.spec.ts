import { appendFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from './fixture';
import { CHANNELS } from '../../electron/channels';
import type { BridgeRequest } from '../src/types';

test('J7 combines /logs with local timings, newest first, without provider payloads', async ({page,app}) => {
  const now = Date.now();
  await page.evaluate(() => window.skazPaper.timings([{metric:'P08',ms:14}]));
  await page.locator('.kb-rail [data-rail=settings]').click();
  await app.evaluate(({ipcMain}, {channel,now}) => {
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, (_event,input:BridgeRequest) => {
      const entry = {sequence:2,at_ms:now + 1000,operation:'provider audio transcription',provider:'openrouter',
        model:'omitted sample',attempt:1,elapsed_ms:6150,outcome:'http_error',status:503,body:'omitted sample'};
      if (input.method === 'GET' && input.path === '/logs') {
        return {ok:true,status:200,data:{capacity:80,dropped:0,entries:[entry,
          {...entry,sequence:1,at_ms:now - 1000,elapsed_ms:8,provider:'omitted sample',operation:'omitted sample',outcome:'ok'},
          {...entry,sequence:0,at_ms:1e30}]}};
      }
      if (input.path === '/kb/settings/privacy') {return {ok:true,status:200,data:{flows:[]}};}
      return {ok:false,status:404,detail:'Unexpected activity request'};
    });
  }, {channel:CHANNELS.request,now});
  await page.locator('#set-nav [data-v=privacy]').click();
  const table = page.getByRole('table', {name:'Activity log'});
  const rows = table.getByRole('row');
  await expect(rows).toHaveCount(3);
  await expect(rows.first().getByRole('cell')).toHaveText([
    /^\d\d:\d\d:\d\d$/, 'Transcription, OpenRouter', 'Failed · 503', '6.2 s',
  ]);
  await expect(rows.nth(1)).toContainText('Sending');
  await expect(rows.last()).toContainText('Provider request');
  await expect(table).not.toContainText('omitted sample');
});

test('J7 shows only recent, completed P08–P15 stages in Privacy', async ({page, dir}) => {
  const file = join(dir, 'performance.jsonl');
  const at = Date.now();
  const other = 'unrelated detail';
  const events = [
    {metric:'P08', ms:24.6, at, other},
    {metric:'P07', ms:99, at},
    {metric:'P16', ms:99, at},
    {metric:'P10.' + other, ms:99, at},
    {metric:'P11.codex', ms:other, at},
    {metric:'P12', ms:-1, at},
    {metric:'P13', ms:86_400_001, at},
    {metric:'P14', ms:1, at:other},
    {metric:'read', ms:99, at},
  ];
  await appendFile(file, 'broken line\n' + events.map(e => JSON.stringify(e)).join('\n') + '\n');
  const recent = await page.evaluate(() => {
    window.skazPaper.timings([
      {metric:'P09', ms:300}, {metric:'P10.codex', ms:1900}, {metric:'P11.hermes', ms:48_200},
      {metric:'P12', ms:17}, {metric:'P13', ms:341.6}, {metric:'P14.opencode', ms:590}, {metric:'P15', ms:210},
    ]);
    return window.skazPaper.readTimings();
  });
  if (!recent) {throw new Error('The test activity log was unavailable');}
  expect(recent.map(entry => entry.metric)).toEqual(['P15','P14.opencode','P13','P12','P11.hermes','P10.codex','P09','P08']);
  expect(recent.at(-1)).toEqual({metric:'P08', ms:24.6, at});
  expect(JSON.stringify(recent)).not.toContain(other);
  await page.locator('.kb-rail [data-rail=settings]').click();
  const privacy = page.locator('#set-nav [data-v=privacy]');
  await privacy.click();
  const table = page.getByRole('table', {name:'Activity log'});
  const rows = table.getByRole('row');
  await expect(rows).toHaveCount(8);
  await expect(rows.nth(5).getByRole('cell')).toHaveText([
    /^\d\d:\d\d:\d\d$/, 'Waiting for the agent to start, Codex', 'Finished', '1.9 s',
  ]);
  await expect(rows.nth(4)).toContainText('48.2 s');
  await expect(rows.nth(1)).toContainText('OpenCode');
  await expect(rows.last()).toContainText('Sending');
  await expect(table).not.toContainText(other);

  // Reopening Privacy takes a new bounded snapshot even within the ordinary settings cache lifetime.
  await page.locator('#set-nav [data-v=look]').click();
  await expect(table).toHaveCount(0);
  const batch = Array.from({length:100}, (_, ms) => JSON.stringify({metric:'P12', ms, at}));
  await appendFile(file, batch.join('\n') + '\n');
  await privacy.click();
  await expect(rows).toHaveCount(80);
  await expect(rows.first()).toContainText('99 ms');
  await expect(rows.last()).toContainText('20 ms');
});
