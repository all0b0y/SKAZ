// Trusted Electron main client for SKAZ-owned state and grants. This is never exposed over preload.
import type { Agent } from 'node:http';
import { record, text } from './capabilityValues';
import { localAgent, requestLocal } from './localHttp';
import type { BackendManager } from '../backend';

type Method = 'GET' | 'POST';
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const PRODUCT_CHANGES = /^\/kb\/internal\/bb\/product\/[a-zA-Z0-9_-]{1,128}\/changes\?after=[0-9]{1,16}$/u;

export class BbBackendError extends Error {
  constructor(readonly status: number, readonly code?: string, readonly undoMessage?: string, reason?: string) {
    super(reason ?? BbBackendError.generic(status));
  }

  private static generic(status: number) {return `SKAZ backend request failed (HTTP ${status}).`;}
  get reason() {return this.message === BbBackendError.generic(this.status) ? undefined : this.message;}
}

export interface BbBackend {
  request<T>(method: Method, path: string, body?: unknown, signal?: AbortSignal): Promise<T>;
}

function permitted(method: Method, path: string): boolean {
  if (method === 'GET' && (path === '/kb/library' || path === '/kb/status' || path === '/kb/accounts')) { return true; }
  if (/[\r\n]/u.test(path)) { return false; }
  if (method === 'GET') {
    return /^\/kb\/accounts\/route\/(?:codex|hermes|opencode)(?:\?provider=[a-zA-Z0-9_.-]{1,80})?$/u.test(path)
      || /^\/kb\/internal\/bb\/adoption\/[a-zA-Z0-9_-]{1,128}$/u.test(path)
      || path === '/kb/internal/bb/deletions'
      || /^\/kb\/internal\/bb\/history(?:\?skip=[0-9]{1,9})?$/u.test(path)
      || path === '/kb/internal/bb/settings/humanizer'
      || /^\/kb\/internal\/bb\/product\/[a-zA-Z0-9_-]{1,128}\/[a-zA-Z0-9_-]{1,128}\/files\/file-[a-f0-9]{12}(?:\?metadata=true)?$/u.test(path)
      || /^\/kb\/internal\/bb\/connections\/ext-[a-f0-9]{12}$/u.test(path)
      || PRODUCT_CHANGES.test(path)
      || /^\/kb\/internal\/bb\/product\/[a-zA-Z0-9_-]{1,128}(?:\?(?:offset=[0-9]{1,9}|since=[0-9]{1,16}))?$/u.test(path)
      || /^\/kb\/internal\/bb\/bindings(?:\/(?:[a-zA-Z0-9_-]{1,128})|\?include_archived=(?:true|false))?$/u.test(path);
  }
  return method === 'POST' && (
    /^\/kb\/internal\/bb\/(?:bind|scope|archive|restore|activate|revoke|citations|material-activity|study-parts|compose|sync-chat|preview|turn-inputs|check-dispatch|cancel-turn|complete-turn|history|project-answer-parts|export|export-items|save-answer|save-chat)$/u.test(path)
    || path === '/kb/internal/bb/settings/humanizer'
    || /^\/kb\/internal\/bb\/tool-grants\/[a-zA-Z0-9_-]{1,128}$/u.test(path)
    || /^\/kb\/internal\/bb\/product\/[a-zA-Z0-9_-]{1,128}\/[a-zA-Z0-9_-]{1,128}\/(?:decide|undo|answer)$/u.test(path)
    || /^\/kb\/internal\/bb\/deletions\/(?:prepare|cancel|finish)$/u.test(path)
    || path === '/kb/internal/bb/artifacts/read'
    || path === '/kb/internal/bb/background/claim'
    || /^\/kb\/internal\/bb\/background\/jobs\/[a-zA-Z0-9_-]{1,128}$/u.test(path)
  );
}

export function createBbBackend(manager: Pick<BackendManager, 'getHandle'>): BbBackend {
  let pool: { port: number; token: string; agent: Agent; events?: Agent; lifetime: AbortController } | undefined;
  return {
    async request<T>(method: Method, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
      if (!permitted(method, path) || (method === 'GET' && body !== undefined)) {
        throw new Error('Invalid SKAZ internal request.');
      }
      const handle = manager.getHandle();
      if (pool && (pool.port !== handle?.port || pool.token !== handle?.token)) {
        pool.lifetime.abort();
        pool = undefined;
      }
      if (!handle) { throw new Error('SKAZ backend is unavailable.'); }
      if (!pool) {
        const lifetime = new AbortController();
        pool = { ...handle, agent: localAgent(lifetime.signal), lifetime };
      }
      const { lifetime } = pool;
      // The single foreground long poll must not occupy a regular request slot.
      const agent = PRODUCT_CHANGES.test(path) ? pool.events ??= localAgent(lifetime.signal) : pool.agent;
      const payload = body === undefined ? undefined : JSON.stringify(body);
      const deadline = AbortSignal.any([lifetime.signal, AbortSignal.timeout(35_000), ...(signal ? [signal] : [])]);
      return new Promise<T>((resolve, reject) => {
        requestLocal({
          hostname: '127.0.0.1', port: handle.port, path, method, agent,
          headers: { Authorization: `Bearer ${handle.token}`, ...(payload !== undefined && {
            'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload),
          }) }, signal: deadline,
        }, payload, (response) => {
          const status = response.statusCode ?? 0;
          const success = status >= 200 && status < 300;
          const limit = success ? MAX_RESPONSE_BYTES : 8192;
          const chunks: Array<Buffer> = [];
          let length = 0;
          response.on('error', reject);
          response.on('data', (chunk: Buffer) => {
            length += chunk.length;
            if (length > limit) {
              response.destroy(success ? new Error('SKAZ internal response is too large.') : new BbBackendError(status));
              return;
            }
            chunks.push(chunk);
          });
          response.on('end', () => {
            try {
              const data: unknown = length === 0 ? undefined : JSON.parse(Buffer.concat(chunks).toString('utf8'));
              if (!success) {
                const responseBody = record(data);
                // Only ChatRoute refusals on save carry a public reason and domain code.
                if (method === 'POST' && (path === '/kb/internal/bb/save-answer' || path === '/kb/internal/bb/save-chat')
                    && status >= 400 && status < 500) {
                  const detail = record(responseBody?.detail);
                  const reason = text(responseBody?.detail ?? responseBody?.message, 4096) ?? text(detail?.message, 4096);
                  const saveCode = responseBody?.code ?? responseBody?.error_code ?? detail?.error_code ?? detail?.code;
                  reject(new BbBackendError(status, typeof saveCode === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/u.test(saveCode)
                    ? saveCode : undefined, undefined, reason ?? undefined));
                  return;
                }
                const code = record(responseBody?.detail)?.error_code ?? responseBody?.error_code ?? responseBody?.detail;
                // ChatRoute exposes a user-facing refusal for Undo. Keep all other internal details private.
                const refusal = method === 'POST' && path.startsWith('/kb/internal/bb/product/')
                  && path.endsWith('/undo') && (status === 409 || status === 404)
                  ? text(responseBody?.detail, 1024) : null;
                reject(new BbBackendError(status, typeof code === 'string' && /^BB_[A-Z_]{1,64}$/u.test(code) ? code : undefined,
                  refusal ?? undefined));
              } else {
                // The authenticated Python route owns its response schema. Callers check security-sensitive IDs and grants.
                // oxlint-disable-next-line typescript/no-unsafe-type-assertion
                resolve(data as T);
              }
            } catch { reject(success ? new Error('Invalid SKAZ internal response.') : new BbBackendError(status)); }
          });
        }, reject);
      });
    },
  };
}
