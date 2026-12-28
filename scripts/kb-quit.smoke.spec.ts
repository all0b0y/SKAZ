import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { launchIsolatedSmoke } from './isolatedSmoke';

// The user's rule: SKAZ leaves the screen within 200 ms of a close (window close or Cmd+Q) when no audio is
// at risk; saving and stopping the backend then finish unseen, and the process still exits on its own.
const BUDGET_MS = 200;

// Decision 3f′: closing the window quits only with the setting on; by default it hides into the tray (below).
for (const how of ['window close, "Closing the window quits SKAZ" on', 'Cmd+Q (app.quit)'] as const) {
  test(`the window is gone within ${BUDGET_MS} ms — ${how}`, async () => {
    test.setTimeout(120_000);
    const { app, close } = await launchIsolatedSmoke('skaz-quit-');
    try {
      const page = await app.firstWindow();
      await expect(page.getByTestId('titlebar')).toBeVisible({ timeout: 60_000 });
      await page.waitForTimeout(1500); // the backend is up and idle
      const closeQuits = how !== 'Cmd+Q (app.quit)';
      if (closeQuits) { expect(await page.evaluate(() => window.skaz.setCloseQuits!(true))).toBe(true); }
      const marks = path.join(fs.realpathSync(os.tmpdir()), `skaz-quit-marks-${process.pid}-${Date.now()}.json`);
      const exited = new Promise<void>((resolve) => { app.process().once('exit', () => resolve()); });
      await app.evaluate(({ BrowserWindow, app: main }, { mode, file }) => {
        const nodeFs = process.getBuiltinModule('node:fs');
        const win = BrowserWindow.getAllWindows()[0];
        if (!win) { throw new Error('Expected the smoke window'); }
        const out: Record<string, number> = {};
        const start = performance.now();
        const mark = (k: string) => { out[k] ??= Math.round(performance.now() - start); nodeFs.writeFileSync(file, JSON.stringify(out)); };
        win.once('hide', () => mark('hidden'));
        main.once('will-quit', () => mark('willQuit'));
        if (mode) { win.close(); } else { main.quit(); }
        if (!win.isVisible()) { mark('hidden'); }
      }, { mode: closeQuits, file: marks });
      await Promise.race([exited, new Promise((_, reject) => { setTimeout(() => reject(new Error('SKAZ did not exit within 15 s')), 15_000); })]);
      const out: unknown = JSON.parse(fs.readFileSync(marks, 'utf8'));
      fs.rmSync(marks, { force: true });
      if (!out || typeof out !== 'object') { throw new Error('Missing quit timing results'); }
      const hidden = 'hidden' in out && typeof out.hidden === 'number' ? out.hidden : undefined;
      const willQuit = 'willQuit' in out && typeof out.willQuit === 'number' ? out.willQuit : undefined;
      process.stdout.write(`[kb-quit] ${how}: hidden after ${hidden} ms, quit after ${willQuit} ms\n`);
      expect(hidden, 'the window never left the screen').toBeDefined();
      expect(hidden).toBeLessThanOrEqual(BUDGET_MS);
      expect(willQuit, 'the app never reached will-quit').toBeDefined();
    } finally {
      await close().catch(() => undefined);
    }
  });
}

// Decision 3f′: by default closing leaves the screen just as fast but quits nothing; the Dock brings the window
// back, the one-time hint is recorded, and a real quit from the tray state still exits fully.
test(`closing the window keeps SKAZ running in the tray, off the screen within ${BUDGET_MS} ms; a quit still exits`, async () => {
  test.setTimeout(120_000);
  const { app, close, profile } = await launchIsolatedSmoke('skaz-tray-');
  const closeWindow = () => app.evaluate(({ BrowserWindow }) => new Promise<number>((resolve) => {
    const win = BrowserWindow.getAllWindows()[0];
    if (!win) { throw new Error('Expected the smoke window'); }
    const start = performance.now();
    const done = () => resolve(Math.round(performance.now() - start));
    // Measured as the quit tests above do: off the screen once hidden (macOS fires 'hide' only after its
    // fade-out animation, ~270 ms, while the window is already ordered out).
    win.once('hide', done);
    win.close();
    if (!win.isVisible()) { done(); }
  }));
  const windows = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((win) => win.isVisible()));
  const backendPhase = (page: Awaited<ReturnType<typeof app.firstWindow>>) => page.evaluate(async () => (await window.skaz.getBackendStatus()).phase);
  try {
    const page = await app.firstWindow();
    await expect.poll(() => backendPhase(page), { timeout: 60_000 }).toBe('ready');
    let exited = false;
    const exit = new Promise<void>((resolve) => { app.process().once('exit', () => { exited = true; resolve(); }); });

    expect(await closeWindow()).toBeLessThanOrEqual(BUDGET_MS);
    await page.waitForTimeout(1500);
    expect(exited, 'closing the window quit SKAZ').toBe(false);
    expect(await windows(), 'the window should be hidden, not destroyed').toEqual([false]);
    expect(await backendPhase(page)).toBe('ready');

    // A fresh profile writes tray.json only after showing the first-close hint. On systems
    // without notifications it must leave the hint pending for a later close.
    const notifications = await app.evaluate(({ Notification }) => Notification.isSupported());
    const prefsFile = path.join(profile, 'tray.json');
    expect(await page.evaluate(() => window.skaz.getCloseQuits!())).toBe(false);
    if (notifications) {
      const prefs: unknown = JSON.parse(fs.readFileSync(prefsFile, 'utf8'));
      expect(prefs).toEqual({ closeQuits: false, hintShown: true });
    } else {
      expect(fs.existsSync(prefsFile)).toBe(false);
    }

    // A Dock click brings it back; closing again hides again.
    await app.evaluate(({ app: main }) => { main.emit('activate'); });
    await expect.poll(windows).toEqual([true]);
    expect(await closeWindow()).toBeLessThanOrEqual(BUDGET_MS);
    expect(exited).toBe(false);

    // Quit in the tray menu and Cmd+Q are both app.quit: from the hidden window it still exits on its own.
    await app.evaluate(({ app: main }) => { setImmediate(() => main.quit()); });
    await Promise.race([exit, new Promise((_, reject) => { setTimeout(() => reject(new Error('SKAZ did not exit within 15 s')), 15_000); })]);
  } finally {
    await close().catch(() => undefined);
  }
});

// The user's rule: a fast relaunch must find the previous SKAZ fully gone, so the new backend can open the
// database and queue. A Dock click / second launch during the unseen shutdown reaches the OLD process; it must
// relaunch only after its backend has exited — and a launch right after the exit must bring a backend up.
test('a fast relaunch during the shutdown waits for the old backend, then a new backend starts', async () => {
  test.setTimeout(180_000);
  const first = await launchIsolatedSmoke('skaz-relaunch-', { keepProfile: true });
  const { profile } = first;
  try {
    const page = await first.app.firstWindow();
    await expect.poll(() => page.evaluate(async () => (await window.skaz.getBackendStatus()).phase), { timeout: 60_000 }).toBe('ready');
    // The window close below is this shutdown's trigger, so closing has to quit here (decision 3f′).
    expect(await page.evaluate(() => window.skaz.setCloseQuits!(true))).toBe(true);
    const backendPid = Number(execFileSync('pgrep', ['-P', String(first.app.process().pid), '-f', 'skaz --port'], { encoding: 'utf8' }).trim().split('\n')[0]);
    expect(backendPid, 'the backend process was not found').toBeGreaterThan(0);
    const marks = path.join(fs.realpathSync(os.tmpdir()), `skaz-relaunch-marks-${process.pid}-${Date.now()}.json`);
    const exited = new Promise<void>((resolve) => { first.app.process().once('exit', () => resolve()); });
    await first.app.evaluate(({ BrowserWindow, app: main }, { pid, file }) => {
      const nodeFs = process.getBuiltinModule('node:fs');
      const out: Record<string, number | boolean> = {};
      const save = () => nodeFs.writeFileSync(file, JSON.stringify(out));
      // The real app.relaunch would start an app this test can't control; record when it is asked for instead.
      main.relaunch = () => {
        out.relaunches = (typeof out.relaunches === 'number' ? out.relaunches : 0) + 1;
        try { process.kill(pid, 0); out.backendAliveAtRelaunch = true; } catch { out.backendAliveAtRelaunch = false; }
        save();
      };
      save();
      const win = BrowserWindow.getAllWindows()[0];
      if (!win) { throw new Error('Expected the smoke window'); }
      win.close();
      // The user clicks SKAZ in the Dock (macOS 'activate') and launches it again (second instance) at once.
      main.emit('activate');
      main.emit('second-instance', {}, [], '');
    }, { pid: backendPid, file: marks });
    await Promise.race([exited, new Promise((_, reject) => { setTimeout(() => reject(new Error('SKAZ did not exit within 15 s')), 15_000); })]);
    const out: unknown = JSON.parse(fs.readFileSync(marks, 'utf8'));
    fs.rmSync(marks, { force: true });
    expect(out, 'the launch during the shutdown was lost').toHaveProperty('relaunches', 1);
    expect(out, 'relaunch was asked for while the old backend still ran').toHaveProperty('backendAliveAtRelaunch', false);
    // Launch again right away on the same profile: the new backend must come up.
    const second = await launchIsolatedSmoke('skaz-relaunch-', { profile, keepProfile: true });
    try {
      const page2 = await second.app.firstWindow();
      await expect.poll(() => page2.evaluate(async () => (await window.skaz.getBackendStatus()).phase), { timeout: 60_000 }).toBe('ready');
    } finally {
      await second.close();
    }
  } finally {
    await first.close().catch(() => undefined);
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 60, retryDelay: 250 });
  }
});
