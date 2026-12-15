import { setTimeout as sleep } from 'node:timers/promises';
import type { BrowserWindow } from 'electron';
import type { ElectronApplication, JSHandle, Page } from 'playwright';
import { monitor } from './resources';

type Sample = (metric:string, value:number) => void;
type Options = { resources:boolean; ci:boolean; frame?:string; long?:boolean };
type Window = JSHandle<BrowserWindow>;
type Event = {
  name:string; ph:string; pid:number; tid:number; ts:number; dur?:number;
  args?:{data?:{timerId?:number;timeout?:number;singleShot?:boolean}};
};
type Timer = { first:number; last:number; count:number };
const minute = 60_000;

// Node fetch (backend) and node:http (private BB transport and backend) use
// separate diagnostics channels. Observe starts, including long waits and
// WebSocket handshakes, once. Never replace fetch, IPC or an HTTP handler.
// A socket opened before the window, individual WS messages, subprocess
// traffic and external hosts aren't new Electron loopback HTTP requests.
async function observe(app:ElectronApplication) {
  return app.evaluateHandle(() => {
    const dc = process.getBuiltinModule('node:diagnostics_channel');
    let backend = 0, bb = 0, observedLibrary = false;
    function observeStart(message:unknown) {
      if (!message || typeof message !== 'object' || !('request' in message)) {return;}
      const req = message.request;
      if (!req || typeof req !== 'object' || !('path' in req)) {return;}
      const host = 'origin' in req ? req.origin : 'host' in req ? req.host : null;
      const origin = host && typeof host === 'object' && 'origin' in host ? host.origin : host;
      if (typeof origin !== 'string' || !/^(?:https?:\/\/)?(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?\/?$/i.test(origin)) {return;}
      if (req.path === '/kb/library') {observedLibrary = true;}
      // /health is ambiguous between the two services. Its bucket doesn't affect I03.
      if (typeof req.path === 'string' && /^\/(?:api(?:\/|$)|ws(?:[?]|$))/.test(req.path)) {bb++;}
      else {backend++;}
    }
    const names = ['undici:request:create', 'http.client.request.start'];
    for (const name of names) {dc.subscribe(name, observeStart);}
    return {
      reset() { backend = 0; bb = 0; },
      read() { return {backend,bb}; },
      calibrated() { return observedLibrary; },
      stop() { for (const name of names) {dc.unsubscribe(name, observeStart);} },
    };
  });
}

// Repeated intervals keep one id. Chain one-shot timers synchronously armed
// inside a firing back to that firing. Count observed cadence, not requested
// delay. Unrelated one-shots and work crossing an async boundary aren't
// assumed to be a loop. The timeline is for this Chromium renderer, not Node.
function timerCount(events:Array<Event>) {
  const timers = new Map<string,Timer>();
  const root = new Map<string,string>();
  const shots = new Set<string>();
  const active = new Map<number,{id:string;end:number}>();
  for (const e of events.sort((a,b) => a.ts-b.ts)) {
    const data = e.args?.data;
    if (typeof data?.timerId !== 'number') {continue;}
    const id = e.tid + ':' + data.timerId;
    if (e.name === 'TimerInstall') {
      if (data.singleShot) {shots.add(id);}
      const parent = active.get(e.tid);
      if (data.singleShot && parent && parent.end >= e.ts && shots.has(parent.id)) {
        root.set(id, root.get(parent.id) ?? parent.id);
      }
      continue;
    }
    active.set(e.tid, {id, end:e.ts + (e.dur ?? 0)});
    const key = root.get(id) ?? id;
    const timer = timers.get(key) ?? {first:e.ts, last:e.ts, count:0};
    timer.last = e.ts;
    timer.count++;
    timers.set(key, timer);
  }
  // Trace timestamps use microseconds. Require repeated firings, allowing
  // 1 ms timestamp jitter around a one-second interval.
  return [...timers.values()].filter(t => t.count > 1 && (t.last - t.first) < 999_000 * (t.count - 1)).length;
}

function isTraceEvent(value:unknown):value is Event {
  return value !== null && typeof value === 'object'
    && 'name' in value && typeof value.name === 'string'
    && 'pid' in value && typeof value.pid === 'number'
    && 'tid' in value && typeof value.tid === 'number'
    && 'ts' in value && typeof value.ts === 'number'
    && 'ph' in value && typeof value.ph === 'string';
}

async function trace(page:Page, pid:number, work:()=>Promise<void>) {
  const session = await page.context().newCDPSession(page);
  const timers:Array<Event> = [];
  let frames = 0, animation = 0;
  session.on('Tracing.dataCollected', batch => {
    const events:ReadonlyArray<unknown> = batch.value;
    for (const e of events) {
      if (!isTraceEvent(e) || e.pid !== pid || e.ph === 'E' || e.ph === 'e') {continue;}
      if (e.name === 'DrawFrame') {frames++;}
      if (e.name === 'FireAnimationFrame') {animation++;}
      if (e.name === 'TimerInstall' || e.name === 'TimerFire') {timers.push(e);}
    }
  });
  try {
    await session.send('Tracing.start', {
      categories:'-*,devtools.timeline,disabled-by-default-devtools.timeline.frame',
      transferMode:'ReportEvents',
    });
    try { await work(); }
    finally {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await new Promise<void>((resolve,reject) => {
          timer = setTimeout(() => reject(new Error('Missing Chromium trace completion.')), 12_000);
          session.once('Tracing.tracingComplete', result => {
            if (result.dataLossOccurred) {reject(new Error('Chromium dropped trace data.'));}
            else {resolve();}
          });
          session.send('Tracing.end').catch(reject);
        });
      } finally { clearTimeout(timer); }
    }
    return {frames, animation, frequent:timerCount(timers), fires:timers.filter(t => t.name === 'TimerFire').length};
  } finally { await session.detach(); }
}

async function show(win:Window, page:Page) {
  await win.evaluate(w => {
    if (w.isMinimized()) {w.restore();}
    w.show();
    w.focus();
  });
  await page.waitForFunction(() => !document.hidden && document.documentElement.dataset.hidden === 'false',
    undefined, {timeout:8000, polling:100});
}

async function minimize(win:Window, page:Page) {
  await win.evaluate(w => w.minimize());
  await sleep(1200);
  const minimized = await win.evaluate(w => w.isMinimized());
  // Xvfb without a window manager might not support minimization. A hidden
  // window can still be checked for I04, without claiming C02 on this host.
  if (!minimized) {await win.evaluate(w => w.hide());}
  await page.waitForFunction(() => document.documentElement.dataset.hidden === 'true', undefined, {timeout:8000, polling:100});
  return minimized;
}

async function ready(page:Page, pid:number) {
  await page.locator('.kb-app[data-ready=true]').waitFor({state:'visible'});
  await page.locator('[data-rail=chats]').click();
  const collapsed = page.locator('[data-act=side-toggle][aria-expanded=false]');
  if (await collapsed.count()) {await collapsed.click();}
  const chat = page.locator('[data-chat-id]').filter({hasText:/discussion \d{3}/}).first();
  await chat.waitFor({state:'visible'});
  // Positive control outside the measured minute. Reject a silent observer
  // instead of reporting a spurious zero. No test marker runs during idle.
  const check = await trace(page,pid,async () => {
    await chat.click();
    try {
      await page.locator('.ch-scroll').waitFor({state:'visible'});
    } catch (error) {
      // Print only element counts from the disposable seed, never chat text.
      const state = await page.evaluate(() => ['.sd-row[aria-current=true]','.ch-col','.ch-scroll',
        '.ch-col [role=alert]','.ch-col[role=status]','.cmp__field','.scrim'].map(
        selector => [selector,document.querySelectorAll(selector).length]));
      throw new Error('Chat did not settle. ' + JSON.stringify(state), {cause:error});
    }
    await page.mouse.move(8,8);
    await page.evaluate(async () => {
      const response = await window.skaz.request({method:'GET',path:'/kb/library'});
      if (!response.ok) {throw new Error('Backend request for observer calibration failed.');}
      await new Promise<void>(resolve => {
        requestAnimationFrame(() => {
          let count = 0;
          const timer = setInterval(() => {
            if (++count === 3) { clearInterval(timer); resolve(); }
          }, 25);
        });
      });
    });
    await sleep(400);
  });
  if (!check.frames || !check.frequent || !check.animation) {
    throw new Error('Missing positive Chromium control. Counts ' + JSON.stringify(check));
  }
}

/** Use the assembled app and the disposable benchmark seed. The isolated
 * window stays untouched during each minute. Never write raw traces to disk.
 * C03 samples an explicitly visible animals canvas, separately from idle.
 */
export async function idle(app:ElectronApplication, page:Page, sample:Sample, options:Options) {
  if (!page.url().startsWith('file:')) {throw new Error('Idle metrics require the assembled file build.');}
  const win = await app.browserWindow(page) as Window;
  const requests = await observe(app);
  const pid = await win.evaluate(w => w.webContents.getOSProcessId());
  const measure = (name:string, work:()=>Promise<void>) => options.resources ? monitor(app,name,work,sample) : work();
  const ci = (metric:string,value:number,max=0) => {
    sample(metric,value);
    if (options.ci && value > max) {violations.push(metric + ' = ' + value + ' (limit ' + max + ')');}
  };
  const violations:Array<string> = [];
  try {
    await show(win,page);
    if (options.frame) {
      await page.locator('[data-rail=settings]').click();
      await page.locator('#set-nav [data-v=window]').click();
      const toggle=page.locator('#set-body [data-row=glass]').getByRole('switch');
      const glass=options.frame==='on';
      if ((await toggle.getAttribute('aria-checked')==='true')!==glass) {await toggle.click();}
      await page.locator('html[data-glass='+options.frame+']').waitFor({state:'attached'});
      sample('C01.frame_glass',Number(glass));
    }
    await ready(page,pid);
    if (!await requests.evaluate(r => r.calibrated())) {throw new Error('Missing library GET in the positive control.');}
    await sleep(10_000);
    const observeMinute = async (hidden:boolean, suffix = '') => {
      const valid = async () => {
        const nativeHidden = await win.evaluate(w => w.isMinimized() || !w.isVisible());
        const validState = await page.evaluate(expected => (expected || !document.hidden) &&
          document.documentElement.dataset.hidden === String(expected) && !!document.querySelector('.ch-scroll'), hidden);
        if (nativeHidden !== hidden || !validState || await win.evaluate(w => w.webContents.getOSProcessId()) !== pid) {
          throw new Error('Window visibility or renderer changed during the idle sample.');
        }
      };
      await valid();
      await measure((hidden ? 'C02' : 'C01') + suffix, async () => {
        const result = await trace(page,pid,async () => {
          await requests.evaluate(r => r.reset());
          await sleep(minute);
          const counts = await requests.evaluate(r => r.read());
          if (!hidden) {
            sample('I03.backend'+suffix,counts.backend);
            sample('I03.bb'+suffix,counts.bb);
            ci('I03.requests'+suffix,counts.backend+counts.bb,2);
          }
        });
        if (hidden) {
          ci('I04.frames'+suffix,result.frames);
          ci('I04.animation_callbacks'+suffix,result.animation);
        } else {
          ci('I01.frames'+suffix,result.frames);
          ci('I02.frequent_timers'+suffix,result.frequent);
        }
      });
      await valid();
    };
    const pair = async (suffix = '') => {
      await observeMinute(false, suffix);
      sample('C02.minimized'+suffix,Number(await minimize(win,page)));
      await sleep(1800);
      await observeMinute(true, suffix);
      await show(win,page);
    };
    const start = performance.now();
    await pair();
    if (options.long && options.resources) {
      // Keep the first minute and its gates. Report a second pair separately
      // after normally idle provider workers have had time to exit.
      await sleep(Math.max(0, 5*minute - (performance.now() - start)));
      sample('C01.later.elapsed_s',(performance.now() - start)/1000);
      await pair('.later');
    }
    if (options.resources) {
      await page.locator('.sd-head [aria-label="New chat"]').click();
      const canvas = page.locator('canvas.h8-cv');
      await canvas.waitFor({state:'visible'});
      await page.waitForFunction(() => document.hasFocus() && document.querySelector('canvas.h8-cv')?.getAttribute('width'),
        undefined, {timeout:8000});
      const area = await canvas.boundingBox();
      if (!area) {throw new Error('Home canvas is not visible.');}
      const wake = (i:number) => page.mouse.move(area.x + area.width * .2 + i, area.y + area.height * .25);
      await wake(0);
      await sleep(1000);
      // The supplied zoo sleeps 3.8 s after the last pointer move. Keep C03
      // active using physical pointer input solely in this separate sample.
      await measure('C03',async () => {
        for (let i=1; i<=4; i++) { await wake(i); await sleep(2500); }
      });
    }
    if (violations.length) {throw new Error(violations.join(', '));}
  } finally {
    try { await show(win,page); }
    finally {
      try { await requests.evaluate(r => r.stop()); }
      finally { await requests.dispose(); await win.dispose(); }
    }
  }
}
