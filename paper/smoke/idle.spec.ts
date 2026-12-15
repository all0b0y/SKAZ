import { test, expect } from '@playwright/test';
import { idle } from '../perf/idle';
import { launch, makeProfile, ready, release, seedProfile } from './desktop';

// Use the unmodified packaged bridge. The regular chat fixture substitutes BB.
test('[perf:I01] [perf:I02] [perf:I03] [perf:I04] a minute each with chat visible and hidden', async () => {
  const info = test.info();
  test.setTimeout(360_000);
  const dir = await makeProfile();
  const values:Record<string,number> = {};
  try {
    await seedProfile(dir,'benchmark');
    const app = await launch(dir);
    try {
      const page = await ready(app,dir,'benchmark');
      await idle(app,page,(name,value) => { values[name] = value; },{ci:true,resources:false});
      expect(values['I01.frames']).toEqual(0);
      expect(values['I02.frequent_timers']).toEqual(0);
      expect(values['I03.requests']).toBeLessThanOrEqual(2);
      expect(values['I04.frames']).toEqual(0);
      expect(values['I04.animation_callbacks']).toEqual(0);
      expect(await page.evaluate(() => document.visibilityState)).toEqual('visible');
    } finally { await app.close(); }
  } finally {
    await release(dir);
    await info.attach('idle-counters',{body:JSON.stringify(values),contentType:'application/json'});
  }
});
