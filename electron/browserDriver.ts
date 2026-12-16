// A hidden, disposable page. Navigation is an approved public HTTPS GET, never arbitrary
// evaluation, form submission or access to the app's own renderer or the user's paper reader.
import { randomUUID } from 'node:crypto';
import { session, WebContentsView } from 'electron';
import type { BrowserDriver, BrowserSnapshot } from './browserBridge';
import snapshot from './browserSnapshot.js?raw';

export function browserRequest(payload: unknown) {
  if (!payload || typeof payload !== 'object' || !('action' in payload)
      || !('url' in payload) || !('proxyPort' in payload)
      || (payload.action !== 'read' && payload.action !== 'search') || typeof payload.url !== 'string'
      || payload.url.length > 4096 || typeof payload.proxyPort !== 'number'
      || !Number.isInteger(payload.proxyPort) || payload.proxyPort < 1024 || payload.proxyPort > 65_535) {
    throw new Error('Invalid browser operation');
  }
  const url = new URL(payload.url);
  if (!browserTarget(url.href, url.origin)) { throw new Error('Invalid website'); }
  return { url, port: payload.proxyPort };
}

export function browserTarget(raw: string, origin: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' && u.origin === origin && !u.username && !u.password && !u.port
      && /^[a-z0-9.-]+\.[a-z][a-z0-9-]*$/u.test(u.hostname) && !u.hostname.endsWith('.local')
      && !u.hostname.endsWith('.localhost') && !u.hostname.endsWith('.internal');
  } catch { return false; }
}

function isSnapshot(value: unknown): value is BrowserSnapshot {
  return !!value && typeof value === 'object'
    && 'url' in value && typeof value.url === 'string'
    && 'text' in value && typeof value.text === 'string'
    && 'pending' in value && typeof value.pending === 'boolean'
    && 'truncated' in value && typeof value.truncated === 'boolean';
}

// WebContents and app use the same certificate event. Only the app declaration
// spells out that omitting the certificate cancels the request.
interface ClientCertificateSelection {
  choose(certificate?: Electron.Certificate): void;
}

class Slot {
  private readonly isolated = session.fromPartition('skaz-agent-' + randomUUID(), { cache: false });
  private origin = '';
  private view?: WebContentsView;
  busy = false;

  constructor() {
    const ses = this.isolated;
    ses.setPermissionRequestHandler((_wc, _perm, respond) => respond(false));
    ses.setPermissionCheckHandler(() => false);
    ses.setDevicePermissionHandler(() => false);
    ses.setSpellCheckerEnabled(false);
    ses.on('will-download', e => e.preventDefault());
    ses.webRequest.onBeforeRequest((d, reply) => {
      const allowed = d.method === 'GET' && browserTarget(d.url, this.origin)
        && ['mainFrame', 'stylesheet', 'script', 'xhr'].includes(d.resourceType);
      reply({ cancel: !allowed });
    });
    ses.webRequest.onBeforeSendHeaders((d, reply) => {
      const headers = d.requestHeaders;
      for (const name of Object.keys(headers)) {
        if (/^(cookie|authorization|proxy-authorization|referer)$/iu.test(name)) { delete headers[name]; }
      }
      reply({ requestHeaders: headers });
    });
    ses.webRequest.onHeadersReceived((d, reply) => {
      const headers = d.responseHeaders ?? {};
      for (const name of Object.keys(headers)) {
        if (/^(set-cookie|set-cookie2|alt-svc|clear-site-data)$/iu.test(name)) { delete headers[name]; }
      }
      reply({ responseHeaders: headers });
    });
  }

  stop(): void {
    this.origin = '';
    const wc = this.view?.webContents;
    this.view = undefined;
    if (wc && !wc.isDestroyed()) { wc.close({ waitForBeforeUnload: false }); }
  }

  async run(payload: unknown, signal: AbortSignal): Promise<BrowserSnapshot> {
    const { url, port } = browserRequest(payload);
    const ses = this.isolated;
    // No direct fallback. The local tunnel pins the checked destination for this request, including VPN routes.
    await ses.setProxy({ mode: 'fixed_servers', proxyRules: 'http://127.0.0.1:' + port, proxyBypassRules: '<-loopback>' });
    signal.throwIfAborted();
    this.origin = url.origin;
    const view = new WebContentsView({
      webPreferences: {
        session: ses, nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true,
        disableDialogs: true, backgroundThrottling: false, webviewTag: false, spellcheck: false,
      },
    });
    this.view = view;
    view.setBounds({ x: 0, y: 0, width: 1240, height: 850 });
    const wc = view.webContents;
    wc.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
    wc.setWindowOpenHandler(() => ({ action: 'deny' }));
    wc.on('will-attach-webview', e => e.preventDefault());
    // Only loadURL starts a navigation. Block page-initiated navigations, including same-site GET forms.
    wc.on('will-navigate', e => e.preventDefault());
    wc.on('will-redirect', e => { if (!browserTarget(e.url, this.origin)) { e.preventDefault(); } });
    // Never present OS client certificates to arbitrary public HTTPS sites.
    wc.on('select-client-certificate', (e, _url, _list, callback) => {
      e.preventDefault();
      const selection: ClientCertificateSelection = { choose: callback };
      selection.choose();
    });
    await wc.loadURL(url.href);
    const deadline = Date.now() + 10_000;
    for (;;) {
      signal.throwIfAborted();
      if (!browserTarget(wc.getURL(), this.origin)) { throw new Error('Blocked redirect'); }
      const data: unknown = await wc.executeJavaScriptInIsolatedWorld(732, [{ code: snapshot }]);
      if (!isSnapshot(data) || !browserTarget(data.url, this.origin)) { throw new Error('Blocked page'); }
      if (!data.pending || Date.now() >= deadline) {
        while (Buffer.byteLength(JSON.stringify(data)) > 120 * 1024 && data.text.length) {
          data.text = data.text.slice(0, Math.floor(data.text.length / 2));
          data.truncated = true;
        }
        return data;
      }
      await new Promise(resolve => { setTimeout(resolve, 250); });
    }
  }

  async reset(): Promise<void> {
    this.stop();
    await this.isolated.closeAllConnections();
    await this.isolated.clearAuthCache();
    await this.isolated.clearData();
  }
}

export function createBrowserDriver(): BrowserDriver {
  let closed = false;
  const pool = new Set<Slot>();
  const running = new Set<AbortController>();
  return {
    async request(payload, caller) {
      const available = [...pool].find(slot => !slot.busy);
      if (closed || (!available && pool.size >= 3)) { throw new Error('Browser busy'); }
      const slot = available ?? new Slot();
      pool.add(slot);
      slot.busy = true;
      const controller = new AbortController();
      running.add(controller);
      const signal = AbortSignal.any([caller, controller.signal, AbortSignal.timeout(28_000)]);
      const stop = () => slot.stop();
      signal.addEventListener('abort', stop, { once: true });
      try {
        return await slot.run(payload, signal);
      } finally {
        signal.removeEventListener('abort', stop);
        running.delete(controller);
        try { await slot.reset(); }
        catch { pool.delete(slot); }
        slot.busy = false;
      }
    },
    close() {
      closed = true;
      for (const c of running) { c.abort(); }
      for (const slot of pool) { slot.stop(); }
      pool.clear();
    },
  };
}
