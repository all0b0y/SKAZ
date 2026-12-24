import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { isBbProviderId } from '../../frontend/src/api/bbProviders';
import { hasErrorCode } from '../bbRuntimePolicy';

export interface SkazMcpGrant {
  threadId: string;
  projectId: string;
  hostId: string;
  providerId: string;
  port: number;
  expiresAtMs: number;
  grant: string;
  /** Private dispatch-hook credential. It must never enter the provider's MCP configuration. */
  dispatchKey: string;
  humanizerEnabled?: boolean;
  instructions?: string;
}

const ID = /^[A-Za-z0-9_-]{1,128}$/u;
const TOKEN = /^[A-Za-z0-9_-]{43}$/u;
const MAX_INSTRUCTIONS_CHARS = 32_768;
const MAX_BYTES = 36_864;

function checkDirectory(directory: string): void {
  const stat = lstatSync(directory);
  if (!stat.isDirectory()) {
    throw new Error('SKAZ requires a private BB grant directory');
  }
  if (process.platform !== 'win32' && (stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0)) {
    throw new Error('SKAZ requires a private BB grant directory');
  }
}

function grantDirectory(dataDir: string, create: boolean): string | null {
  if (!isAbsolute(dataDir)) { throw new Error('Invalid SKAZ grant location'); }
  checkDirectory(dataDir);
  const directory = join(dataDir, 'skaz-mcp-grants');
  try {
    if (create) {
      try { mkdirSync(directory, { mode: 0o700 }); } catch (error) {
        if (!hasErrorCode(error, 'EEXIST')) { throw error; }
      }
    }
    checkDirectory(directory);
  } catch (error) {
    if (!create && hasErrorCode(error, 'ENOENT')) { return null; }
    throw error;
  }
  return directory;
}

function grantFilename(threadId: string): string {
  return `${createHash('sha256').update(threadId).digest('hex')}.json`;
}

function grantPath(dataDir: string, threadId: string, create: boolean): string | null {
  if (!ID.test(threadId)) { throw new Error('Invalid SKAZ grant location'); }
  const directory = grantDirectory(dataDir, create);
  return directory ? join(directory, grantFilename(threadId)) : null;
}

function readRecord(file: string) {
  let fd: number;
  try {
    if (process.platform === 'win32' && lstatSync(file).isSymbolicLink()) {
      throw new Error('Invalid SKAZ grant file');
    }
    const flags = process.platform === 'win32'
      ? constants.O_RDONLY
      : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
    fd = openSync(file, flags);
  } catch (error) {
    if (hasErrorCode(error, 'ENOENT')) { return null; }
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    const posixDenied = process.platform !== 'win32' && (stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0);
    if (!stat.isFile() || stat.nlink !== 1 || posixDenied || stat.size > MAX_BYTES) {
      throw new Error('Invalid SKAZ grant file');
    }
    const bytes = Buffer.alloc(MAX_BYTES + 1);
    const length = readSync(fd, bytes, 0, bytes.length, 0);
    if (length !== stat.size) { throw new Error('SKAZ grant file changed while reading'); }
    let record: unknown;
    try { record = JSON.parse(bytes.toString('utf8', 0, length)); } catch { return null; }
    if (!record || typeof record !== 'object' || Array.isArray(record)) { return null; }
    return {
      threadId: 'threadId' in record ? record.threadId : undefined,
      projectId: 'projectId' in record ? record.projectId : undefined,
      hostId: 'hostId' in record ? record.hostId : undefined,
      providerId: 'providerId' in record ? record.providerId : undefined,
      port: 'port' in record ? record.port : undefined,
      expiresAtMs: 'expiresAtMs' in record ? record.expiresAtMs : undefined,
      grant: 'grant' in record ? record.grant : undefined,
      dispatchKey: 'dispatchKey' in record ? record.dispatchKey : undefined,
      humanizerEnabled: 'humanizerEnabled' in record && record.humanizerEnabled === true,
      instructions: 'instructions' in record && typeof record.instructions === 'string' ? record.instructions : undefined,
    };
  } finally { closeSync(fd); }
}

/**
 * What writing a grant changes for a provider session that already exists:
 * - `access`: the address, credential, tuple or skills changed, so the session must restart before it is used;
 * - `instructions`: only SKAZ's session rules changed (for example the wiki language), which a session reads
 *   when it starts, so a running session may finish with its current rules;
 * - `none`: nothing the session depends on changed.
 */
export type SkazMcpGrantChange = 'none' | 'instructions' | 'access';

function grantChange(previous: ReturnType<typeof readRecord>, record: SkazMcpGrant): SkazMcpGrantChange {
  const { threadId, projectId, hostId, providerId, port, grant, humanizerEnabled = false, instructions } = record;
  if (!previous || previous.threadId !== threadId || previous.projectId !== projectId
    || previous.hostId !== hostId || previous.providerId !== providerId || previous.port !== port || previous.grant !== grant
    || (previous.humanizerEnabled === true) !== humanizerEnabled) {
    return 'access';
  }
  return previous.instructions !== instructions ? 'instructions' : 'none';
}

/** Read-only check of what writing this grant changes for an existing provider session. */
export function skazMcpGrantChange(dataDir: string, record: SkazMcpGrant): SkazMcpGrantChange {
  const file = grantPath(dataDir, record.threadId, false);
  if (!file) { return 'access'; }
  return grantChange(readRecord(file), record);
}

export function hasLiveSkazMcpGrant(dataDir: string, threadId: string): boolean {
  const file = grantPath(dataDir, threadId, false);
  const existing = file ? readRecord(file) : null;
  return Boolean(existing && typeof existing.expiresAtMs === 'number' && existing.expiresAtMs > Date.now());
}

/** The session rules this thread's agent works with. */
export function skazMcpInstructions(dataDir: string, threadId: string): string | undefined {
  const file = grantPath(dataDir, threadId, false);
  return (file ? readRecord(file) : null)?.instructions;
}

/**
 * The grant to write while the provider session keeps running: the new access data with the rules that session
 * started with, so the change is still detected (and the session restarted) once it is idle.
 */
export function keepSkazMcpInstructions(dataDir: string, record: SkazMcpGrant): SkazMcpGrant {
  const file = grantPath(dataDir, record.threadId, false);
  const previous = file ? readRecord(file) : null;
  if (!previous) { return record; }
  const { instructions: _next, ...rest } = record;
  return previous.instructions !== undefined ? { ...rest, instructions: previous.instructions } : rest;
}

/** Returns whether BB must reconnect to pick up a changed address, credential or tuple. */
export function writeSkazMcpGrant(dataDir: string, record: SkazMcpGrant): boolean {
  const {
    threadId, projectId, hostId, providerId, port, expiresAtMs, grant, dispatchKey,
    humanizerEnabled = false, instructions,
  } = record;
  if (!ID.test(threadId) || !ID.test(projectId) || !ID.test(hostId) || !isBbProviderId(providerId)
    || !Number.isSafeInteger(port) || port < 1024 || port > 65_535
    || !Number.isSafeInteger(expiresAtMs) || expiresAtMs <= Date.now() || !TOKEN.test(grant)
    || !TOKEN.test(dispatchKey) || dispatchKey === grant || typeof humanizerEnabled !== 'boolean'
    || (instructions !== undefined && (typeof instructions !== 'string' || instructions.length > MAX_INSTRUCTIONS_CHARS))) {
    throw new Error('Invalid SKAZ MCP grant');
  }
  const file = grantPath(dataDir, threadId, true);
  if (!file) { throw new Error('SKAZ grant directory is unavailable'); }
  const previous = readRecord(file);
  const changed = grantChange(previous, record) !== 'none';
  if (!changed && previous?.expiresAtMs === expiresAtMs && previous.dispatchKey === dispatchKey) { return false; }
  const contents = JSON.stringify({
    threadId, projectId, hostId, providerId, port, expiresAtMs, grant, dispatchKey, humanizerEnabled,
    instructions,
  });
  if (Buffer.byteLength(contents, 'utf8') > MAX_BYTES) { throw new Error('Invalid SKAZ MCP grant'); }
  const temporary = `${file}.${randomUUID()}.tmp`;
  const fd = openSync(temporary, 'wx', 0o600);
  try {
    try { writeFileSync(fd, contents); } finally { closeSync(fd); }
    renameSync(temporary, file);
  } finally { rmSync(temporary, { force: true }); }
  return changed;
}

export function removeSkazMcpGrant(dataDir: string, threadId: string, grant?: string): void {
  const file = grantPath(dataDir, threadId, false);
  if (!file) { return; }
  if (grant === undefined || readRecord(file)?.grant === grant) { rmSync(file, { force: true }); }
}

/** Remove only valid SKAZ artifacts from the private, non-symlink grant directory. */
export function invalidateSkazMcpGrants(dataDir: string): void {
  const directory = grantDirectory(dataDir, false);
  if (!directory) { return; }
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isFile() || !/^[a-f0-9]{64}\.json$/u.test(entry.name)) { continue; }
    const file = join(directory, entry.name);
    const record = readRecord(file);
    if (typeof record?.threadId !== 'string' || !ID.test(record.threadId) || grantFilename(record.threadId) !== entry.name
      || typeof record.grant !== 'string' || !TOKEN.test(record.grant)) { continue; }
    rmSync(file, { force: true });
  }
}
