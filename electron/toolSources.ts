import { basename, isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { JsonResponse } from '../frontend/src/api/bridge';
import type { KbCheckedSource, KbExternalItem } from '../frontend/src/api/kb/types.gen';

interface Consent {
  owner: number;
  chooseSkill(): Promise<string | null>;
  confirm(message: string, detail: string, action: string): Promise<boolean>;
}
type ToolPath = '/kb/settings/tools/check' | '/kb/settings/tools';
type Post = (path: ToolPath, body: unknown) => Promise<JsonResponse<unknown>>;

const packageName = String.raw`[a-zA-Z0-9][a-zA-Z0-9_-]*(?:\.[a-zA-Z0-9_-]+)*`;
const command = new RegExp(`^(?:npx (?:@${packageName}/)?${packageName}(?:@\\d+\\.\\d+\\.\\d+)?|uvx ${packageName}(?:==\\d+\\.\\d+\\.\\d+)?)$`);
const hidden = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

function validUrl(source: string, kind: 'mcp' | 'skill') {
  try {
    if (!/^https?:\/\//i.test(source)) { return false; }
    const url = new URL(source);
    const loopback = ['localhost', '[::1]', '127.0.0.1'].includes(url.hostname);
    return !/[\s\\#]/.test(source) && !url.username && !url.password && !!url.hostname && url.port !== '0'
      && (url.protocol === 'https:' || (kind === 'mcp' && loopback && url.protocol === 'http:'));
  } catch { return false; }
}
const refused = (detail: string) => ({ ok: false as const, status: 0, detail });
const cancelled = () => refused('Cancelled. Nothing was added.');

/** No renderer-supplied destination, consent flag or arbitrary POST body reaches the backend. */
export function toolSources(post: Post) {
  let pending: { source: string; checked: KbCheckedSource; owner: number; expires: number } | null = null;
  let busy = false;
  async function check(consent: Consent, kind: unknown, raw: unknown): Promise<JsonResponse<KbCheckedSource>> {
    if (busy || (kind !== 'mcp' && kind !== 'skill')) { return refused('Unavailable source check.'); }
    busy = true;
    pending = null;
    try {
      let source: string;
      if (raw === null && kind === 'skill') {
        const path = await consent.chooseSkill();
        if (!path) { return cancelled(); }
        if (!isAbsolute(path) || basename(path) !== 'SKILL.md' || hidden.test(path) || path.startsWith('\\\\')) {
          return refused('Choose a local SKILL.md file.');
        }
        source = pathToFileURL(path).href;
      } else {
        if (typeof raw !== 'string' || raw.length > 4096 || hidden.test(raw)) { return refused('Invalid source.'); }
        source = raw.trim();
        const local = kind === 'mcp' && source.length <= 240 && command.test(source);
        if (!local && !validUrl(source, kind)) {
          return refused(kind === 'mcp' ? 'Enter an HTTPS URL, a localhost URL or npx/uvx followed by a package name.'
            : 'Enter an HTTPS skill URL or choose SKILL.md.');
        }
        if (!await consent.confirm(local ? 'Run this MCP package to list its tools?' : 'Check this source?',
          source + (local ? '\n\nThis may download and run third-party code with your user permissions. Only run packages you trust.'
            : '\n\nSKAZ will contact this address to check what it offers.'), local ? 'Run and check' : 'Check')) {
          return cancelled();
        }
      }
      const result = await post('/kb/settings/tools/check', { kind, url: source });
      if (!result.ok) { return result; }
      const checked = result.data as KbCheckedSource;
      if (!checked || checked.kind !== kind || !checked.check_id || !checked.recipient || hidden.test(checked.recipient)) {
        return refused('The source check returned an incomplete result.');
      }
      pending = { source, checked, owner: consent.owner, expires: Date.now() + 300_000 };
      return { ...result, data: checked };
    } catch { return refused('The source could not be checked.'); }
    finally { busy = false; }
  }
  async function connect(consent: Consent, checkId: unknown): Promise<JsonResponse<KbExternalItem>> {
    if (busy || !pending || pending.owner !== consent.owner || checkId !== pending.checked.check_id
        || pending.expires <= Date.now()) { return refused('Check the source again.'); }
    const { source, checked } = pending;
    busy = true;
    try {
      const local = command.test(source);
      const detail = [
        checked.recipient,
        checked.trust === 'unverified' ? 'The publisher is unverified.' : null,
        local ? 'This package will run on your computer when tools are refreshed or used.' : null,
        checked.kind === 'mcp' ? 'Each chat still follows its permissions.' : 'Only the checked skill instructions will be installed.',
      ].filter(Boolean).join('\n\n');
      if (!await consent.confirm(checked.kind === 'mcp' ? 'Add this MCP connection?' : 'Install this skill?', detail, 'Add')) {
        return cancelled();
      }
      pending = null;
      const result = await post('/kb/settings/tools', {
        url: source, check_id: checked.check_id, acknowledge_unverified: checked.trust === 'unverified',
      });
      if (!result.ok) { return result; }
      return { ...result, data: result.data as KbExternalItem };
    } catch { return refused('The source could not be added.'); }
    finally { busy = false; }
  }
  return { check, connect };
}
