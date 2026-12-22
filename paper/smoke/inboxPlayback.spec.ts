import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { environment, python, root } from './desktop';
import { expect, test as base } from './fixture';

const test = base.extend({
  dir: async ({dir}, provide) => {
    await promisify(execFile)(python, ['-m', 'paper.smoke.inbox_playback_seed', dir], {cwd:root, env:environment(dir)});
    await provide(dir);
  },
});

test('a time in the Inbox starts a local video at the selected word only for that visit', async ({page}) => {
  const title = 'Offline timestamp check';
  const decision = page.locator('.nb-q').filter({hasText:'Check timed words'});
  const player = page.locator('.m52[data-kind=video]');
  const media = player.locator('video');
  const openDecision = async () => {
    await page.locator('[data-rail=notifications]').click();
    await decision.locator('.nb-q__t').click();
    await expect(decision.locator('.nb-corr input:checked')).toHaveCount(2);
  };
  const playAt = async (label:string, seconds:number) => {
    await openDecision();
    await decision.getByRole('button', {name:'Open at ' + label}).click();
    await expect(media).toHaveAttribute('aria-label',title);
    await expect(player).toHaveAttribute('data-playing','true');
    // The muted renderer plays a real local video. Check where playback actually
    // started as well as advancement, since a seek alone changes currentTime.
    await expect.poll(() => media.evaluate(el => el.closest('video')?.currentTime ?? -1)).toBeGreaterThan(seconds + .15);
    const start = await media.evaluate(el => {
      const played = el.closest('video')?.played;
      return played?.length ? played.start(0) : -1;
    });
    expect(start).toBeCloseTo(seconds, 1);
    await expect(media).toHaveJSProperty('paused',false);
  };
  const expectPausedOnOpen = async () => {
    await expect(media).toHaveAttribute('aria-label',title);
    await expect(media).toHaveJSProperty('duration',84);
    await expect(media).toHaveJSProperty('paused',true);
    expect(await media.evaluate(el => el.closest('video')?.played.length)).toBe(0);
  };

  await playAt('01:06',66);
  await expect(media).toHaveJSProperty('controls',true);
  // The native Chromium player owns its play/pause control and keyboard handling.
  await media.press('Space');
  await expect(media).toHaveJSProperty('paused',true);
  await player.getByRole('button',{name:'All materials', exact:true}).click();
  await page.locator('.mt-row').filter({hasText:title}).press('Control+Enter');
  await expectPausedOnOpen();

  await playAt('00:00',0);
  await page.reload();
  await expectPausedOnOpen();
  await openDecision();
  await decision.getByText('Read in context').click();
  await expectPausedOnOpen();
});

// SKAZ keeps no playable copy of sound (18 December). Its text is the place to check a word.
test('a time in the Inbox opens the text of a sound recording at that moment, without a player', async ({page}) => {
  const decision = page.locator('.nb-q').filter({hasText:'Check words in the memo'});
  await page.locator('[data-rail=notifications]').click();
  await decision.locator('.nb-q__t').click();
  await decision.getByRole('button', {name:'Open at 01:06'}).click();
  const reader = page.locator('.r50p__pages');
  await expect(reader).toBeVisible();
  const passage = reader.locator('[data-fragment]').filter({hasText:'Sample passage number 12.'});
  await expect(passage).toBeInViewport();
  await expect(page.locator('.rdr-title')).toHaveText('Offline voice memo');
  await expect(page.locator('video,audio')).toHaveCount(0);
});
