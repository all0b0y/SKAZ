// A hidden, disposable page. Navigation is an approved public HTTPS GET, never arbitrary
// evaluation, form submission or access to the app's own renderer or the user's paper reader.
import { randomUUID } from 'node:crypto';
import { session, WebContentsView } from 'electron';
import type { BrowserDriver, BrowserSnapshot } from './browserBridge';
import { BrowserRefusal } from './browserBridge';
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

// Budget the encoded JSON including metadata, escaped characters and the truncation flag.
function fitSnapshot(page: BrowserSnapshot): BrowserSnapshot {
  const limit = 120 * 1024;
  if (Buffer.byteLength(JSON.stringify(page)) <= limit) {return page;}
  const result = {...page, text: '', truncated: true};
  const budget = limit - Buffer.byteLength(JSON.stringify(result));
  if (budget < 0) {throw new Error('Browser metadata too large');}
  const letters = Array.from(page.text);
  let low = 0;
  let high = letters.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const text = letters.slice(0, mid).join('');
    if (Buffer.byteLength(JSON.stringify(text)) - 2 <= budget) {low = mid;}
    else {high = mid - 1;}
  }
  result.text = letters.slice(0, low).join('');
  return result;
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
  private file = false;
  busy = false;

  constructor() {
    const ses = this.isolated;
    ses.setPermissionRequestHandler((_wc, _perm, respond) => respond(false));
    ses.setPermissionCheckHandler(() => false);
    ses.setDevicePermissionHandler(() => false);
    ses.setSpellCheckerEnabled(false);
    ses.on('will-download', (e, _item, contents) => {
      e.preventDefault();
      if (this.view && (!contents || contents === this.view.webContents)) {this.file = true;}
    });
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
        if (d.resourceType === 'mainFrame' && !(d.statusCode >= 300 && d.statusCode < 400)) {
          const value = headers[name]?.[0]?.trim();
          if (value && ((/^content-disposition$/iu.test(name) && /^attachment\b/iu.test(value))
            || (/^content-type$/iu.test(name) && !/^(?:text\/|application\/(?:[\w.-]+\+)?(?:xml|json)\b)/iu.test(value)))) {
            this.file = true;
          }
        }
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
    const search = payload !== null && typeof payload === 'object' && 'action' in payload && payload.action === 'search';
    const ses = this.isolated;
    // No direct fallback. The local tunnel pins the checked destination for this request, including VPN routes.
    await ses.setProxy({ mode: 'fixed_servers', proxyRules: 'http://127.0.0.1:' + port, proxyBypassRules: '<-loopback>' });
    signal.throwIfAborted();
    this.origin = url.origin;
    this.file = false;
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
    let redirected = false;
    wc.on('will-redirect', e => {
      if (!browserTarget(e.url, this.origin)) {
        if (e.isMainFrame !== false) {redirected = true;}
        e.preventDefault();
      }
    });
    // Never present OS client certificates to arbitrary public HTTPS sites.
    wc.on('select-client-certificate', (e, _url, _list, callback) => {
      e.preventDefault();
      const selection: ClientCertificateSelection = { choose: callback };
      selection.choose();
    });
    try {await wc.loadURL(url.href);}
    catch (error) {
      signal.throwIfAborted();
      if (redirected) {throw new BrowserRefusal('redirect', 'Blocked redirect');}
      if (this.file) {throw new BrowserRefusal('not_text');}
      throw error;
    }
    const deadline = Date.now() + 10_000;
    for (;;) {
      signal.throwIfAborted();
      if (this.file) {throw new BrowserRefusal('not_text');}
      if (!browserTarget(wc.getURL(), this.origin)) {throw new BrowserRefusal('redirect', 'Blocked redirect');}
      const data: unknown = await wc.executeJavaScriptInIsolatedWorld(732, [{ code: snapshot }]);
      signal.throwIfAborted();
      if (!isSnapshot(data)) {throw new Error('Blocked page');}
      if (!browserTarget(data.url, this.origin)) {throw new BrowserRefusal('redirect', 'Blocked page');}
      if ('check' in data && data.check === true) {throw new BrowserRefusal('human_check');}
      if (!data.pending || Date.now() >= deadline) {
        // Search results can live in a shadow root outside the page body.
        const hits = search && 'links' in data && Array.isArray(data.links) && data.links.length;
        if (!data.text.trim() && !hits) {throw new BrowserRefusal('empty');}
        return fitSnapshot(data);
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
  const shutdown = new AbortController();
  const pool = new Set<Slot>();
  const waiting = new Set<() => void>();
  function pump() {
    if (shutdown.signal.aborted) {return;}
    for (const start of waiting) {
      if (pool.size >= 3 && [...pool].every(slot => slot.busy)) {break;}
      waiting.delete(start);
      start();
    }
  }
  async function run(slot: Slot, payload: unknown, signal: AbortSignal) {
    try {
      signal.throwIfAborted();
      return await slot.run(payload, signal);
    } finally {
      try {await slot.reset();}
      catch {pool.delete(slot);}
    }
  }
  return {
    request(payload, caller) {
      const deadline = AbortSignal.timeout(28_000);
      const signal = AbortSignal.any([caller, shutdown.signal, deadline]);
      return new Promise<BrowserSnapshot>((resolve, reject) => {
        signal.throwIfAborted();
        function cancel() {
          waiting.delete(start);
          reject(deadline.aborted ? new BrowserRefusal('busy') : new Error('Browser request cancelled'));
        }
        function start() {
          signal.removeEventListener('abort', cancel);
          if (signal.aborted) {cancel(); return;}
          let slot: Slot;
          try {slot = [...pool].find(candidate => !candidate.busy) ?? new Slot();}
          catch (error) {reject(error); return;}
          pool.add(slot);
          slot.busy = true;
          let discard: ReturnType<typeof setTimeout> | undefined;
          function stop() {
            reject(new Error(deadline.aborted ? 'Browser request timed out' : 'Browser request cancelled'));
            // Closing a view normally settles loadURL. Retire the partition if
            // Chromium never acknowledges closure or storage cleanup stalls.
            try {slot.stop();}
            catch {pool.delete(slot);}
            if (caller.aborted || shutdown.signal.aborted) {
              pool.delete(slot);
              pump();
            } else {
              discard = setTimeout(() => {pool.delete(slot); pump();}, 250);
            }
          }
          signal.addEventListener('abort', stop, { once: true });
          void run(slot, payload, signal).then(resolve, reject).finally(() => {
            clearTimeout(discard);
            signal.removeEventListener('abort', stop);
            slot.busy = false;
            pump();
          });
        }
        signal.addEventListener('abort', cancel, {once:true});
        waiting.add(start);
        pump();
      });
    },
    close() {
      shutdown.abort();
      pool.clear();
    },
  };
}
