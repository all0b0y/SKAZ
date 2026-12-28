import { expect, test } from '@playwright/test';
import type { ElectronApplication, Page } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { launchIsolatedSmoke } from './isolatedSmoke';
import type { BridgeRequest, JsonResponse } from '../frontend/src/api/bridge';

interface CaptureFixture {
  barrier: number;
  attempts: number;
  emit: (voiced: boolean) => void;
  release: () => void;
}

declare global {
  interface Window {
    captureFixture?: CaptureFixture;
  }
}

/** An agent CLI the app started (e.g. Hermes setting up its tool environment in SKAZ's own agent folder)
 *  may still be finishing for a few seconds after quit; retry instead of failing the test on cleanup. */
function removeProfile(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 60, retryDelay: 250 });
}

// Recording in the Knowledge Wiki interface on the REAL built Electron app, real preload/IPC policy
// and real local backend, in an isolated profile (ported from the old save-on-quit,
// transcript-only and recording-retry smokes, audit AUDIT-L1 violation 3).
//
// Fixtures, and nothing else:
//  - browser audio acquisition: getUserMedia / AudioContext / AudioWorkletNode are replaced in the
//    page by an injected PCM source that the spec drives frame by frame (no microphone);
//  - the Soniox connector (scripts/fake-soniox): no network; in `words` mode it answers every audio
//    frame with the fixed word "fixture". This is NOT speech recognition — it only lets the
//    lifecycle (live text → quit → restart → continue, provider error → retry) run end to end.
// The stored Soniox key is a placeholder; no provider request is ever made.

const root = path.resolve(__dirname, '..');
const shots = process.env.SKAZ_F2_SHOTS ?? path.join(root, '.runtime', 'shots', 'kb-recording');
const FIXTURE_DIR = path.join(root, 'scripts', 'fake-soniox');
/** One 100 ms window at 16 kHz, the size the recorder chunks into. */
const FRAME = 1600;

interface Running { app: ElectronApplication; page: Page; close: () => Promise<void>; profile: string }

async function launch(prefix: string, env: Record<string, string>, profile?: string): Promise<Running> {
  const { app, close, profile: dir } = await launchIsolatedSmoke(prefix, {
    profile, keepProfile: true, env: { PYTHONPATH: FIXTURE_DIR, ...env },
  });
  const page = await app.firstWindow();
  await page.waitForLoadState('domcontentloaded');
  await expect.poll(() => page.evaluate(async () => (await window.skaz.getBackendStatus()).phase), { timeout: 60_000 }).toBe('ready');
  return { app, page, close, profile: dir };
}

async function bridge<T = unknown>(page: Page, method: BridgeRequest['method'], reqPath: string, body?: unknown): Promise<JsonResponse<T>> {
  return page.evaluate(({ m, p, b }) => {
    const request: BridgeRequest = { method: m, path: p };
    if (b !== undefined) { request.body = b; }
    return window.skaz.request<T>(request);
  }, { m: method, p: reqPath, b: body });
}

function responseData<T>(response: JsonResponse<T>): T {
  if (!response.ok) { throw new Error(response.detail); }
  return response.data;
}

/** First launch done through the real routes: the library in the isolated Documents, a placeholder Soniox key, consent. */
async function prepare(run: Running, { key = true }: { key?: boolean } = {}) {
  const { page, profile } = run;
  // The window may only set recording options on the legacy route (electron/ipcPolicy.ts); consent,
  // provider and key go through the routes the Settings dialogs use.
  const settings = await bridge(page, 'PUT', '/settings', { native_recording_mode: 'transcription' });
  expect(settings.ok, settings.ok ? undefined : settings.detail).toBe(true);
  const speech = await bridge(page, 'PUT', '/kb/settings/speech', { provider: 'soniox', languages: ['ru', 'en'], cloud_consent: true });
  expect(speech.ok, speech.ok ? undefined : speech.detail).toBe(true);
  if (key) {
    const stored = await bridge(page, 'PUT', '/kb/settings/keys/soniox', { key: 'smoke-fixture-key' });
    expect(stored.ok, stored.ok ? undefined : stored.detail).toBe(true);
  }
  const library = await bridge(page, 'POST', '/kb/library', { path: path.join(profile, 'Documents', 'SKAZ') });
  expect(library.ok, library.ok ? undefined : library.detail).toBe(true);
  await page.evaluate(() => localStorage.setItem('skaz.kb.prefs', JSON.stringify({ onboardingDone: true, theme: 'system' })));
  await page.reload();
  await expect(recordButton(page)).not.toHaveAttribute('aria-disabled', /./, { timeout: 30_000 });
}

/** A changed screen at 1440 in light and dark (system theme, emulated). */
async function shoot(page: Page, name: string) {
  await page.setViewportSize({ width: 1440, height: 900 });
  for (const theme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: theme });
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(shots, `${name}-${theme}.png`) });
  }
  await page.emulateMedia({ colorScheme: 'light' });
}

const recordButton = (page: Page) => page.getByRole('button', { name: 'Record', exact: true });
const capsule = (page: Page) => page.getByRole('button', { name: /^(Recording|Paused) \d.*Recording controls$/ });
const livePanel = (page: Page) => page.getByRole('complementary', { name: 'Live recording' });

/** Stop through the capsule's control row (opened by hovering, as a pointer user does). */
async function stopRecording(page: Page) {
  await capsule(page).hover();
  const row = page.getByRole('dialog', { name: 'Recording controls' });
  await expect(row).toBeVisible();
  await row.getByRole('button', { name: 'Stop' }).click();
  await expect(recordButton(page)).toBeVisible({ timeout: 20_000 });
}

/**
 * The injected PCM source. `emit()` delivers one 100 ms frame; with `holdFlush` the worklet answers
 * the recorder's flush barrier only when the spec calls `release()` (audio still in flight), and
 * with `neverFlush` it never answers (the capture graph is stuck).
 */
async function injectCapture(page: Page, mode: 'normal' | 'holdFlush' | 'neverFlush' = 'normal') {
  await page.evaluate(({ mode: m, frame }) => {
    const fixture: CaptureFixture = { barrier: 0, emit: (_voiced) => {}, release: () => {}, attempts: 0 };
    window.captureFixture = fixture;
    const track = { stop() {}, addEventListener() {} };
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: {
      enumerateDevices: async () => [],
      getUserMedia: async () => { fixture.attempts += 1; return { getTracks: () => [track], getAudioTracks: () => [track] }; },
    } });
    class FixtureContext {
      sampleRate = 16_000;
      state = 'running';
      audioWorklet = { addModule: async () => {} };
      createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
      async close() { this.state = 'closed'; }
    }
    class FixtureWorklet {
      port = {
        onmessage: null as null | ((event: { data: Float32Array | { type: string; id: number } }) => void),
        postMessage: (message: { type: string; id: number }) => {
          fixture.barrier = message.id;
          if (m === 'normal') { this.port.onmessage?.({ data: message }); return; }
          // 16 samples still inside the graph when the flush was asked for: the in-flight audio.
          this.port.onmessage?.({ data: new Float32Array(16).fill(-0.5) });
          if (m === 'holdFlush') { fixture.release = () => this.port.onmessage?.({ data: message }); }
        },
        close() {},
      };
      disconnect() {}
      constructor() { fixture.emit = (voiced) => this.port.onmessage?.({ data: new Float32Array(frame).fill(voiced ? 0.5 : 0) }); }
    }
    Object.assign(window, { AudioContext: FixtureContext, AudioWorkletNode: FixtureWorklet });
  }, { mode, frame: FRAME });
}

/** Frames through the injected source: voiced ones get the fixture word, silent ones none. */
const emit = (page: Page, frames: Array<boolean> = [true]) => page.evaluate((list) => {
  const fixture = window.captureFixture;
  if (!fixture) { throw new Error('Missing capture fixture'); }
  for (const voiced of list) { fixture.emit(voiced); }
}, frames);
/** Speech, a pause longer than a monologue gap (2.5 s), speech: the first monologue closes and shows live. */
const PHRASES = [true, ...Array<boolean>(27).fill(false), true];

async function material(page: Page, id: string) {
  return bridge<{ status: string; fragments: Array<{ text: string; start_ms: number | null }> }>(page, 'GET', `/kb/materials/${id}`);
}

async function live(page: Page, sessionId: string) {
  return bridge<{ saved_samples: number; next_sequence: number; audio_retained: boolean; transcription: string }>(page, 'GET', `/sessions/${sessionId}/live`);
}

/** Every file under a directory (the strongest form of "no audio was archived"). */
/** Files under `dir`, skipping folders named in `skip` (walked by hand: an agent may be changing its own folder). */
function filesUnder(dir: string, skip: ReadonlyArray<string> = []): Array<string> {
  if (!fs.existsSync(dir)) { return []; }
  const out: Array<string> = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (skip.includes(full)) { continue; }
    if (entry.isDirectory()) { out.push(...filesUnder(full, skip)); }
    else if (entry.isFile()) { out.push(full); }
  }
  return out;
}

async function recordingIds(page: Page) {
  return page.evaluate(async () => {
    const res = await window.skaz.request<Array<{ id: string; kind: string }>>({ method: 'GET', path: '/kb/materials' });
    if (!res.ok) { throw new Error(res.detail); }
    return res.data.filter((m) => m.kind === 'recording').map((m) => m.id);
  });
}

test.describe.configure({ mode: 'serial' });
test.beforeAll(() => { fs.mkdirSync(shots, { recursive: true }); });

for (const outcome of ['acknowledged', 'quit-timeout'] as const) {
  test(`quit during a recording (${outcome}): in-flight audio is saved, the material keeps its text after restart, recording continues`, async () => {
    test.setTimeout(180_000);
    let run: Running | null = await launch('skaz-kb-quit-', { SKAZ_SMOKE_FAKE_SONIOX: 'words' });
    const profile = run.profile;
    try {
      const { app, page } = run;
      await prepare(run);
      await injectCapture(page, outcome === 'acknowledged' ? 'holdFlush' : 'neverFlush');
      await recordButton(page).click();
      await expect(capsule(page)).toBeVisible();
      await emit(page, PHRASES);
      // The recognised (fixture) text reaches the live panel through the real stream and projection.
      await expect(livePanel(page)).toContainText('fixture', { timeout: 20_000 });
      const [materialId] = await recordingIds(page);
      if (!materialId) { throw new Error('Expected a recorded material'); }

      // Replace only the native dialog decision, keeping the production quit orchestration.
      await app.evaluate(({ dialog }) => {
        const decisions = { calls: 0, discard: false };
        Object.assign(globalThis, { quitDecisions: decisions });
        dialog.showMessageBoxSync = () => { decisions.calls += 1; return decisions.discard ? 1 : 0; };
      });
      const closed = app.waitForEvent('close');
      await app.evaluate(({ app: main }) => { setImmediate(() => main.quit()); });
      await page.waitForFunction(() => (window.captureFixture?.barrier ?? 0) > 0);
      // A second quit and a window close while the flush is pending must not cut it short.
      await app.evaluate(({ app: main, BrowserWindow }) => { main.quit(); BrowserWindow.getAllWindows()[0]?.close(); });
      expect(page.isClosed()).toBe(false);
      expect(await page.evaluate(() => window.skaz.getBackendStatus())).toMatchObject({ phase: 'ready' });
      if (outcome === 'acknowledged') {
        await page.evaluate(() => {
          if (!window.captureFixture) { throw new Error('Missing capture fixture'); }
          window.captureFixture.release();
        });
      } else {
        // The flush never confirms (2 s barrier timeout): SKAZ asks before quitting instead of exiting silently.
        await expect.poll(() => app.evaluate(() => {
          const decisions: unknown = Object.getOwnPropertyDescriptor(globalThis, 'quitDecisions')?.value;
          if (!decisions || typeof decisions !== 'object' || !('calls' in decisions) || typeof decisions.calls !== 'number') {
            throw new Error('Missing quit decisions fixture');
          }
          return decisions.calls;
        }), { timeout: 20_000 }).toBeGreaterThanOrEqual(1);
        expect(page.isClosed()).toBe(false);
        // "Stay" kept SKAZ running with the backend up; the recording itself was stopped and settled.
        await expect(recordButton(page)).toBeVisible();
        await expect(page.getByRole('alert').filter({ hasText: /last moment of audio/ })).toBeVisible();
        await shoot(page, 'quit-unconfirmed-flush');
        expect(await page.evaluate(() => window.skaz.getBackendStatus())).toMatchObject({ phase: 'ready' });
        await app.evaluate(({ app: main }) => {
          const decisions: unknown = Object.getOwnPropertyDescriptor(globalThis, 'quitDecisions')?.value;
          if (!decisions || typeof decisions !== 'object' || !('discard' in decisions)) { throw new Error('Missing quit decisions fixture'); }
          decisions.discard = true;
          setImmediate(() => main.quit());
        });
      }
      await closed;
      run = null;

      // Restart on the same profile: the material and its text are there, the clock includes the in-flight PCM.
      run = await launch('skaz-kb-quit-', { SKAZ_SMOKE_FAKE_SONIOX: 'words' }, profile);
      const again = run.page;
      await again.evaluate(() => localStorage.setItem('skaz.kb.prefs', JSON.stringify({ onboardingDone: true, theme: 'system' })));
      await again.reload();
      await expect(recordButton(again)).not.toHaveAttribute('aria-disabled', /./, { timeout: 30_000 });
      const after = await material(again, materialId);
      expect(after.ok).toBe(true);
      expect(responseData(after).status).toBe('ready');
      expect(responseData(after).fragments.map((f) => f.text).join(' ')).toContain('fixture');
      const view = await bridge<{ session_id: string; recording_state: string }>(again, 'GET', `/kb/recordings/${materialId}`);
      expect(responseData(view).recording_state).toBe('stopped');
      const first = await live(again, responseData(view).session_id);
      // Every frame + the 16 samples that were still in the graph when quit asked for the flush: they
      // are saved in both outcomes. With an unconfirmed flush SKAZ cannot know whether more was still
      // inside the audio graph — which is exactly why it asked before quitting.
      const sent = PHRASES.length * FRAME;
      expect(responseData(first)).toMatchObject({ saved_samples: sent + 16, audio_retained: false });

      // Continue the same recording through the material view (the old "Continue recording").
      await again.getByRole('navigation', { name: 'Sections' }).getByRole('button', { name: /^Materials/ }).click();
      const catalog = again.getByRole('region', { name: 'All materials' }).getByRole('grid', { name: 'Materials' });
      await catalog.locator(`[data-sel-id="${materialId}"]`).getByRole('button', { name: /^Recording/ }).dblclick();
      const doc = again.getByRole('complementary', { name: 'Document' });
      await expect(doc.getByText('fixture', { exact: false }).first()).toBeVisible();
      await injectCapture(again, 'normal');
      if (outcome === 'acknowledged') { await shoot(again, 'continue-after-restart'); }
      await doc.getByRole('button', { name: 'Continue recording' }).click();
      await expect(capsule(again)).toBeVisible();
      await emit(again);
      await expect.poll(async () => responseData(await live(again, responseData(view).session_id)).saved_samples, { timeout: 15_000 })
        .toBe(responseData(first).saved_samples + FRAME);
      await stopRecording(again);
      const continued = await material(again, materialId);
      expect(responseData(continued).status).toBe('ready');
      // Text from before the quit is kept; text of the continued part follows it, later in time.
      const times = responseData(continued).fragments.map((f) => f.start_ms ?? 0);
      expect(times.length).toBeGreaterThanOrEqual(responseData(after).fragments.length);
      expect(responseData(continued).fragments.slice(0, responseData(after).fragments.length).map((f) => f.text)).toEqual(responseData(after).fragments.map((f) => f.text));
      expect((await recordingIds(again))).toEqual([materialId]);

      // Transcript-only (the old transcript-only smoke): the PCM advanced the clock and was never archived.
      expect(responseData(await live(again, responseData(view).session_id))).toMatchObject({ audio_retained: false, saved_samples: responseData(first).saved_samples + FRAME });
      expect(await again.evaluate(() => 'fetchAudio' in window.skaz)).toBe(false);
      // Agent homes (data/agents/*) hold the agents' own files — e.g. Hermes provisions a tool workspace with
      // sample .wav files; they are not recordings.
      const audio = [...filesUnder(path.join(profile, 'data'), [path.join(profile, 'data', 'agents')]),
        ...filesUnder(path.join(profile, 'Documents'))]
        .filter((f) => /\.(wav|pcm|webm|ogg|m4a|mp3|flac)$/i.test(f));
      expect(audio).toEqual([]);
    } finally {
      if (run) {
        await run.app.evaluate(({ dialog }) => { dialog.showMessageBoxSync = () => 1; }).catch(() => {});
        await run.close();
      }
      removeProfile(profile);
    }
  });
}

test('continuous speech with no pause: the live panel shows the words before any monologue closes', async () => {
  test.setTimeout(120_000);
  const run = await launch('skaz-kb-live-', { SKAZ_SMOKE_FAKE_SONIOX: 'words' });
  try {
    const { page } = run;
    await prepare(run);
    await injectCapture(page, 'normal');
    await recordButton(page).click();
    await expect(capsule(page)).toBeVisible();
    const [materialId] = await recordingIds(page);
    if (!materialId) { throw new Error('Expected a recorded material'); }
    // One speaker, voiced frames only: 2 s of speech without a single silent frame, so no
    // monologue can close (pause > 2.5 s, another speaker, or 2 minutes) — the old panel showed nothing here.
    for (let i = 0; i < 20; i += 1) { await emit(page, [true]); }
    const panel = livePanel(page);
    await expect(panel.locator('.kb-live-final')).toContainText('fixture', { timeout: 10_000 });
    const text = await material(page, materialId);
    expect(responseData(text).fragments).toEqual([]);  // nothing closed: the words came through the live route
    await expect(panel.getByText(/Listening/)).toHaveCount(0);
    await shoot(page, 'live-continuous');
    // More continuous speech: the same open monologue grows in place, it doesn't restart.
    const before = (await panel.locator('.kb-live-final').innerText()).split('fixture').length;
    for (let i = 0; i < 10; i += 1) { await emit(page, [true]); }
    await expect.poll(async () => (await panel.locator('.kb-live-final').innerText()).split('fixture').length, { timeout: 10_000 })
      .toBeGreaterThan(before);
    await stopRecording(page);
    // Stop closes it into the material: the same words, shown once.
    const done = await material(page, materialId);
    expect(responseData(done).fragments).toHaveLength(1);
    await expect(panel.locator('.kb-live-final')).toHaveCount(0, { timeout: 10_000 });
    await expect(panel).toContainText('fixture');
  } finally {
    await run.close();
    removeProfile(run.profile);
  }
});

test('provider error: Record says why without a key; recognition stops on its own; Continue recording retries and recovers', async () => {
  test.setTimeout(180_000);
  const control = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'skaz-fake-soniox-')), 'mode');
  fs.writeFileSync(control, 'refuse');
  const run = await launch('skaz-kb-retry-', { SKAZ_SMOKE_FAKE_SONIOX: 'control', SKAZ_SMOKE_FAKE_SONIOX_CONTROL: control });
  try {
    const { page } = run;
    await prepare(run, { key: false });
    await injectCapture(page, 'normal');
    // Not connected: Record says why and nothing records (the stream refuses before any audio is sent).
    await recordButton(page).click();
    const refusal = page.getByRole('dialog', { name: 'Recording didn’t start' });
    await expect(refusal).toContainText(/Soniox/);
    await expect(recordButton(page)).toBeVisible();
    await refusal.getByRole('button', { name: 'OK' }).click();
    const before = new Set(await recordingIds(page));
    expect((await bridge(page, 'PUT', '/kb/settings/keys/soniox', { key: 'smoke-fixture-key' })).ok).toBe(true);

    // Connected but the provider is unreachable: SKAZ retries the same provider, then stops honestly.
    await recordButton(page).click();
    await expect(capsule(page)).toBeVisible();
    await emit(page);
    const panel = livePanel(page);
    // While SKAZ retries the same provider (attempts 2 and 3), the recording UI says so instead of nothing.
    await expect(panel.getByRole('status').filter({ hasText: 'Reconnecting to Soniox…' })).toBeVisible({ timeout: 15_000 });
    await expect(capsule(page)).toContainText('Reconnecting…');
    await expect(panel.getByRole('note')).toContainText('Recording continues');
    await shoot(page, 'reconnecting');
    const stopped = panel.getByRole('alert');
    await expect(stopped).toContainText('Recognition stopped at', { timeout: 30_000 });
    await expect(stopped).toContainText(/Soniox/);
    await expect(stopped).toContainText('Recording won’t continue by itself.');
    await expect(recordButton(page)).toBeVisible();
    await shoot(page, 'retry-stopped');
    const [materialId, ...extra] = (await recordingIds(page)).filter((id) => !before.has(id));
    expect(extra).toEqual([]);
    if (!materialId) { throw new Error('Expected a recording to continue'); }

    // The provider is back: Continue recording reconnects into the same material and recognises.
    fs.writeFileSync(control, 'words');
    await stopped.getByRole('button', { name: 'Continue recording' }).click();
    await expect(capsule(page)).toBeVisible();
    await emit(page, PHRASES);
    await expect(panel).toContainText('fixture', { timeout: 20_000 });
    await expect(panel.getByRole('alert')).toHaveCount(0);
    await stopRecording(page);
    const done = await material(page, materialId);
    expect(responseData(done).status).toBe('ready');
    expect(responseData(done).fragments.map((f) => f.text).join(' ')).toContain('fixture');
    // Continue recorded into the same material: no new one appeared.
    expect((await recordingIds(page)).filter((id) => !before.has(id))).toEqual([materialId]);
  } finally {
    await run.close();
    removeProfile(run.profile);
    fs.rmSync(path.dirname(control), { recursive: true, force: true });
  }
});
