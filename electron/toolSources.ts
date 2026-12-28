import { homedir } from 'node:os';
import { basename, isAbsolute, resolve, sep } from 'node:path';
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
const hidden = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u;

// Native message boxes have a finite height. Keep each untrusted field on
// its own line with its own budget, independent of the scan result.
function dialogLine(value: unknown, max: number) {
  if (typeof value !== 'string') {return '';}
  const line = value.replaceAll(/[\s\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}]+/gu, ' ').trim();
  if (line.length <= max) {return line;}
  return line.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/u, '') + '…';
}

type CheckedSource = KbCheckedSource & {description?: string | null};

function object(value: unknown): value is object {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function optionalText(value: unknown) {
  return value === null || value === undefined || typeof value === 'string';
}

// Only JSON responses reach this boundary, so a tool schema must be a JSON object.
function validTool(tool: unknown) {
  return object(tool) && 'name' in tool && typeof tool.name === 'string'
    && (!('description' in tool) || typeof tool.description === 'string')
    && (!('inputSchema' in tool) || object(tool.inputSchema));
}

function sourceDetails(value: unknown): value is Omit<KbCheckedSource, 'check_id'> {
  return object(value) && 'kind' in value && (value.kind === 'mcp' || value.kind === 'skill')
    && 'name' in value && typeof value.name === 'string'
    && (!('recipient' in value) || optionalText(value.recipient))
    && (!('warning' in value) || optionalText(value.warning))
    && (!('publisher' in value) || optionalText(value.publisher))
    && (!('version' in value) || optionalText(value.version))
    && (!('tools' in value) || (Array.isArray(value.tools) && value.tools.every(validTool)))
    && (!('trust' in value) || value.trust === null || value.trust === 'verified'
      || value.trust === 'unverified' || value.trust === 'local');
}

function checkedSource(value: unknown): value is CheckedSource {
  return sourceDetails(value) && 'check_id' in value && typeof value.check_id === 'string' && !!value.check_id
    && (!('description' in value) || optionalText(value.description));
}

function externalItem(value: unknown): value is KbExternalItem {
  return sourceDetails(value) && 'id' in value && typeof value.id === 'string'
    && 'active' in value && typeof value.active === 'boolean'
    && (!('url' in value) || optionalText(value.url))
    && (!('built_in' in value) || typeof value.built_in === 'boolean');
}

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
const cancelled = () => ({ ...refused('Cancelled. Nothing was added.'), status: 499 });

/** No renderer-supplied destination, consent flag or arbitrary POST body reaches the backend. */
export function toolSources(post: Post) {
  let pending: { source: string; checked: CheckedSource; owner: number; expires: number } | null = null;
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
        if (!isAbsolute(path) || basename(path) !== 'SKILL.md' || hidden.test(path) || path.startsWith('//') || path.startsWith('\\')) {
          return refused('Choose a local SKILL.md file.');
        }
        source = pathToFileURL(path).href;
      } else {
        if (typeof raw !== 'string' || raw.length > 4096 || hidden.test(raw)) { return refused('Invalid source.'); }
        source = raw.trim();
        if (kind === 'skill' && (source.startsWith('~/') || isAbsolute(source))) {
          if (source.startsWith('//') || source.startsWith('\\') || source.startsWith('~//')) { return refused('Choose a local SKILL.md file.'); }
          const path = source.startsWith('~/') ? resolve(homedir(), source.slice(2)) : resolve(source);
          const file = basename(path) === 'SKILL.md';
          const location = file || path.endsWith(sep) ? path : path + sep;
          if (!await consent.confirm(file ? 'Check this local SKILL.md?' : 'Check this local skill folder?', location, 'Check')) { return cancelled(); }
          source = pathToFileURL(location).href;
        } else {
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
      }
      const result = await post('/kb/settings/tools/check', { kind, url: source });
      if (!result.ok) { return result; }
      const checked = result.data;
      if (!checkedSource(checked) || checked.kind !== kind || !checked.recipient || hidden.test(checked.recipient)) {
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
      const warning = dialogLine(checked.warning, 1000);
      const description = dialogLine(checked.description, 500);
      const detail = [
        warning && 'Warning: ' + warning,
        checked.trust === 'unverified' ? 'The publisher is unverified.' : null,
        local ? 'This package will run on your computer when tools are refreshed or used.' : null,
        dialogLine(checked.name, 160),
        dialogLine(checked.recipient, 1500),
        description,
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
      if (!externalItem(result.data) || result.data.kind !== checked.kind) {
        return refused('The connection returned an incomplete result.');
      }
      return { ...result, data: result.data };
    } catch { return refused('The source could not be added.'); }
    finally { busy = false; }
  }
  return { check, connect };
}
