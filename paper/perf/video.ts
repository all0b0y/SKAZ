import { setTimeout as sleep } from 'node:timers/promises';
import type { ElectronApplication, Page } from 'playwright';
import { showInput } from './reader';
import { monitor } from './resources';

function snapshot(page: Page) {
  return page.evaluate(() => {
    const media = document.querySelector('video');
    if (!media || !media.currentSrc.startsWith('skaz-media://library/') || media.error) {
      throw new Error('C10 requires local MP4 playback through the SKAZ media protocol.');
    }
    const bytes = Number(new URL(media.currentSrc).searchParams.get('size'));
    if (!(bytes > 0) || media.videoWidth !== 1920 || media.videoHeight !== 1080 || !(media.duration >= 20)) {
      throw new Error('Unexpected C10 video dimensions, duration or file size.');
    }
    if (document.hidden || media.paused || media.ended || media.seeking || media.playbackRate !== 1) {
      throw new Error('C10 requires visible, uninterrupted normal-speed playback.');
    }
    const quality = media.getVideoPlaybackQuality();
    return {
      wall: performance.now(), media: media.currentTime, duration: media.duration,
      width: media.videoWidth, height: media.videoHeight, bytes,
      frames: quality.totalVideoFrames, dropped: quality.droppedVideoFrames,
    };
  });
}

// Sample the actual player after preroll. No renderer polling during the CPU window.
// Only retain boolean decoder signals. Ignore URLs, player ids and free-form log messages.
export async function video(
  app: ElectronApplication, page: Page, sample: (metric: string, value: number) => void,
): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  const signals = new Map<string,boolean>();
  cdp.on('Media.playerPropertiesChanged', ({properties}) => {
    for (const {name,value} of properties) {
      if (name === 'kIsPlatformVideoDecoder' && (value === 'true' || value === 'false')) {
        signals.set('platform',value === 'true');
      }
      if (name === 'kVideoDecoderName' && value) {
        signals.set('video_toolbox',/VideoToolbox/i.test(value));
        signals.set('ffmpeg',/FFmpeg/i.test(value));
        signals.set('gpu',/GpuVideoDecoder/i.test(value));
      }
    }
  });
  try {
    await cdp.send('Media.enable');
    await showInput(page, 'Offline video pattern');
    await page.locator('.m52v__big').click();
    await page.waitForFunction(() => {
      const media = document.querySelector('video');
      if (!media || media.error) {throw new Error('Failed to start C10 H.264 playback.');}
      return media.currentTime >= 3 && media.readyState >= 2 && !media.paused;
    });
    for (const [key,value] of signals) {sample('C10.decoder.' + key,Number(value));}
  } finally {await cdp.detach();}
  await monitor(app, 'C10', async () => {
    const first = await snapshot(page);
    await sleep(16_000);
    const last = await snapshot(page);
    const elapsed = last.wall - first.wall;
    const played = last.media - first.media;
    const frames = last.frames - first.frames;
    const dropped = last.dropped - first.dropped;
    if (first.bytes !== last.bytes || !(played > 0) || frames <= dropped || dropped < 0) {
      throw new Error('No valid video frame progression in the C10 interval.');
    }
    sample('C10.width', first.width);
    sample('C10.height', first.height);
    sample('C10.bytes', first.bytes);
    sample('C10.duration_s', first.duration);
    sample('C10.elapsed_ms', elapsed);
    sample('C10.played_s', played);
    sample('C10.frames', frames);
    sample('C10.dropped', dropped);
    sample('C10.presented_fps', (frames - dropped) * 1000 / elapsed);
  }, sample);
  await page.locator('video').hover({position:{x:30,y:30}});
  await page.getByRole('button', {name:'Pause', exact:true}).click();
  const clock = () => page.evaluate(() => document.querySelector('video')?.currentTime);
  const paused = await clock();
  await page.getByRole('slider',{name:'Time'}).hover();
  await page.locator('.m52v__tip canvas:not([hidden])').waitFor({state:'visible', timeout:5000});
  const after = await clock();
  if (paused === undefined || after === undefined || Math.abs(paused - after) > .05) {
    throw new Error('Timeline preview changed the playback position.');
  }
  await page.getByLabel('All materials', {exact:true}).click();
}
