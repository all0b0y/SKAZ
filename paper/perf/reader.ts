import type { Locator, Page } from 'playwright';

export async function showInput(page: Page, title: string) {
  await page.locator('[data-rail=materials]').click();
  await page.locator('[data-act=mt-folder]').filter({hasText:'Reader measurements'}).click();
  await page.locator('.mt-row').filter({hasText:title}).press('Control+Enter');
}

type Action = 'chart' | 'reading' | 'moments' | 'save' | 'play';

// Start in the renderer at click dispatch and stop after the first frame with the expected change.
// The media check also requires the actual time to move to the stored position and playback to start.
async function measure(button: Locator, action: Action) {
  await button.scrollIntoViewIfNeeded();
  return button.evaluate(async (target, step) => {
    const el = target.closest('button');
    if (!el || el !== target || el.disabled) {throw new Error('Reader control unavailable');}
    const material = document.querySelector<HTMLElement>('.r50');
    const figure = el.closest<HTMLElement>('figure');
    const media = document.querySelector('video');
    const count = document.querySelector('.m52v__pins')?.querySelectorAll('i:not(.is-draft)').length ?? 0;
    const ready = () => {
      switch (step) {
        case 'chart': return !!figure?.querySelector('.f52__r svg[data-points="1000"]');
        case 'reading': return !!material?.querySelector('[data-extract]');
        case 'moments': return !!material?.querySelector('.m52-fr[data-k=moment]');
        case 'save': return material?.querySelectorAll('.m52v__pins i:not(.is-draft)').length === count + 1;
        case 'play': return !!media && !media.paused && !media.seeking && media.readyState >= 2 &&
          media.currentTime >= 60 && media.currentTime < 72;
      }
    };
    if (ready()) {throw new Error('Unexpected starting state for ' + step);}
    const longTasks: Array<PerformanceEntry> = [];
    const observer = new PerformanceObserver(list => longTasks.push(...list.getEntries()));
    observer.observe({type:'longtask'});
    const start = performance.now();
    try {
      el.click();
      do {
        await new Promise<number>(resolve => { requestAnimationFrame(resolve); });
        if (performance.now() - start > 10_000) {throw new Error('Reader benchmark timed out at ' + step);}
      } while (!ready());
      await new Promise<number>(resolve => { requestAnimationFrame(resolve); });
      const elapsed = performance.now() - start;
      longTasks.push(...observer.takeRecords());
      return {elapsed, tasks:longTasks.filter(task => task.startTime + task.duration > start).length};
    } finally { observer.disconnect(); }
  }, action);
}

async function sliderFps(page: Page) {
  const bar = page.getByRole('slider', {name:'Time'});
  await bar.scrollIntoViewIfNeeded();
  const box = await bar.boundingBox();
  if (!box) {throw new Error('Playback slider missing');}
  const y = box.y + box.height / 2;
  await page.mouse.move(box.x + box.width * .05, y);
  await page.mouse.down();
  const recording = bar.evaluate(el => new Promise<number>((resolve,reject) => {
    let count = 0;
    const start = performance.now();
    const done = () => {
      cancelAnimationFrame(id);
      const ms = performance.now() - start;
      if (count < 2) {reject(new Error('Slider drag did not span two frames'));}
      else {resolve(count * 1000 / ms);}
    };
    el.addEventListener('pointerup', done, {once:true});
    const frame = () => {
      count++;
      if (performance.now() - start > 15_000) {reject(new Error('Slider did not receive pointerup'));}
      else {id = requestAnimationFrame(frame);}
    };
    let id = requestAnimationFrame(frame);
  }));
  try { await page.mouse.move(box.x+box.width*.95, y, {steps:90}); }
  finally { await page.mouse.up(); }
  const fps = await recording;
  if (Number(await bar.getAttribute('aria-valuenow')) < 6400) {throw new Error('Scrubbing missed the target');}
  return fps;
}

export async function reader(page: Page, sample: (metric: string, value: number) => void): Promise<void> {
  await showInput(page, 'Offline chart document');
  const vector = page.locator('figure[data-source=vector]');
  await vector.locator('.f52__o image').waitFor({state:'attached'});
  const graph = await measure(vector.getByText('Redrawn'), 'chart');
  sample('P23', graph.elapsed);
  sample('P23.longtasks', graph.tasks);
  const raster = page.locator('figure[data-source=raster]');
  const reading = await measure(raster.getByLabel('The numbers'), 'reading');
  sample('P24', reading.elapsed);
  await page.locator('[data-extract]').waitFor({state:'detached', timeout:60_000});
  if (await page.locator('.f52d').isVisible()) {await page.locator('.f52d').getByLabel('Close').click();}
  await page.getByLabel('All materials', {exact:true}).click();
  await showInput(page, 'Offline two hour recording');
  await page.waitForFunction(() => {
    const v = document.querySelector('video');
    return v && v.readyState >= 1 && Math.abs(v.duration - 7200) < .1 &&
      document.querySelectorAll('.m52v__pins i').length >= 119;
  });
  const list = await measure(page.getByRole('tab', {name:/Moments/}), 'moments');
  sample('P26.list', list.elapsed);
  const first = page.locator('.m52-fr[data-k=moment]').first();
  const seek = await measure(first.getByLabel('Show it'), 'play');
  sample('P25', seek.elapsed);
  await page.getByRole('button', {name:'Pause', exact:true}).click();
  await page.getByRole('button', {name:'Save a moment'}).click();
  const save = await measure(page.locator('.m52-mo').getByText('Save moment', {exact:true}), 'save');
  sample('P26.save', save.elapsed);
  sample('P26.slider.fps', await sliderFps(page));
  await page.getByLabel('All materials', {exact:true}).click();
}
