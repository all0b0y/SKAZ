// Audit probes of the desktop browser. Each test states the correct behaviour; a failure is a finding.
import { EventEmitter } from 'node:events';
import { runInNewContext } from 'node:vm';
import { expect, it, vi } from 'vitest';
import { createBrowserDriver } from '../../../electron/browserDriver';
import snapshot from '../../../electron/browserSnapshot.js?raw';
import { fake, pageOf } from './fakes';

const electron = vi.hoisted(() => ({ fromPartition: vi.fn(), view: vi.fn<(options: unknown) => object>() }));
vi.mock('electron', () => ({
  session: { fromPartition: electron.fromPartition },
  WebContentsView: class { constructor(o: unknown) { return electron.view(o); } },
}));

const url = 'https://example.org/a';
const command = { action: 'read', proxyPort: 49_300, url };
const signal = () => new AbortController().signal;

function fixture(data: unknown, load: () => Promise<void> = async () => {}) {
  const hook = vi.fn();
  electron.fromPartition.mockImplementation(() => Object.assign(new EventEmitter(), {
    webRequest: { onBeforeRequest: hook, onBeforeSendHeaders: hook, onHeadersReceived: hook },
    setProxy: vi.fn(), setPermissionRequestHandler: hook, setPermissionCheckHandler: hook,
    setDevicePermissionHandler: hook, setSpellCheckerEnabled: hook, closeAllConnections: vi.fn(),
    clearAuthCache: vi.fn(), clearData: vi.fn(),
  }));
  electron.view.mockImplementation(() => ({ setBounds: vi.fn(), webContents: Object.assign(new EventEmitter(), {
    loadURL: load, isDestroyed: () => false, close: vi.fn(), getURL: () => url,
    setWebRTCIPHandlingPolicy: vi.fn(), setWindowOpenHandler: vi.fn(),
    executeJavaScriptInIsolatedWorld: async () => structuredClone(data),
  }) }));
  return createBrowserDriver();
}

it('serves four reads asked at once', async () => {
  const driver = fixture({ url, text: 'ok', pending: false, truncated: false },
    () => new Promise(resolve => { setTimeout(resolve, 20); }));
  const done = await Promise.allSettled(Array.from({ length: 4 }, () => driver.request(command, signal())));
  expect(done.map(r => r.status === 'fulfilled' ? 'ok' : String(r.reason))).toEqual(['ok', 'ok', 'ok', 'ok']);
});

const length = async (letter: string) => {
  const driver = fixture({ url, text: letter.repeat(65_000), pending: false, truncated: false });
  return (await driver.request(command, signal())).text.length;
};
it('keeps a Russian page as long as an English one', async () => {
  expect(await length('a')).toBeGreaterThan(55_000);
  expect(await length('я')).toBeGreaterThan(55_000);
});

it('reads the whole article page, not its first teaser', () => {
  const doc = pageOf('<div class="promo"><article>Teaser: another story</article></div>'
    + '<article>The first post of the thread</article><article>The answer everyone came for</article>');
  const result = fake<{ text: string }>(runInNewContext(snapshot, { document: doc, location: new URL(url), URL }));
  expect(result.text).toContain('The answer everyone came for');
});
