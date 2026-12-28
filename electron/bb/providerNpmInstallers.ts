import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, open, rename, rm, symlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { bbProviderToolsPath } from '../bbRuntime';

export const OPEN_CODE_VERSION = '2.4.5';
export const CODEX_VERSION = '0.175.0';
interface PackageIdentity { url: string; integrity: string; size: number }
const OPEN_CODE = {
  url: `https://registry.npmjs.org/@opencode/cli-darwin-arm64/-/cli-darwin-arm64-${OPEN_CODE_VERSION}.tgz`,
  integrity: 'cmA4auFTAzS6XkN5An08OChETyUbUN9GJsPoEbWczwvMWCyykkJkWyZMxH0OAlWdMie8Ct51ZDn6Z5sn0xSNIA==',
  size: 117_366_346,
};
const CODEX = {
  url: `https://registry.npmjs.org/@openai/codex/-/codex-${CODEX_VERSION}-darwin-arm64.tgz`,
  integrity: '+v4q0Nr+JAyyqrJGOcQGmJ64Tqcg7FK7bw2XnMNQQ6AGRxwaMUuXi4p9HUjfuC9C31ddnGrfVuiYftQq/QEQ1g==',
  size: 138_533_890,
};
const OPEN_CODE_BINARY_SIZE = 235_846_720;
const CODEX_VENDOR = 'package/vendor/aarch64-apple-darwin';
const MAX_DOWNLOAD_MS = 180_000;
const run = promisify(execFile);

export function supportsPrivateProviderInstall() {
  return process.platform === 'darwin' && process.arch === 'arm64';
}

export async function privateDirectory(path: string) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const entry = await lstat(path);
  if (!entry.isDirectory() || entry.uid !== process.getuid?.() || (entry.mode & 0o077) !== 0) {
    throw new Error('The provider installation directory is not private.');
  }
}

async function downloadArchive(target: string, identity: PackageIdentity, signal: AbortSignal) {
  const response = await fetch(identity.url, { redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(MAX_DOWNLOAD_MS)]) });
  if (!response.ok || response.body === null) { throw new Error('The official provider package is unavailable.'); }
  const hash = createHash('sha512');
  const file = await open(target, 'wx', 0o600);
  const reader = response.body.getReader();
  let total = 0;
  try {
    while (true) {
      const item: { done: boolean; value?: unknown } = await reader.read();
      if (item.done) { break; }
      if (!ArrayBuffer.isView(item.value)) { throw new Error('The package stream returned invalid data.'); }
      const bytes = Buffer.from(item.value.buffer, item.value.byteOffset, item.value.byteLength);
      total += bytes.byteLength;
      if (total > identity.size) { throw new Error('The official provider package has an unexpected size.'); }
      hash.update(bytes);
      await file.writeFile(bytes);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    await file.close();
  }
  if (total !== identity.size || hash.digest('base64') !== identity.integrity) {
    throw new Error('The official provider package failed integrity verification.');
  }
}

async function extractExecutable(archive: string, target: string, signal: AbortSignal) {
  const file = await open(target, 'wx', 0o700);
  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn('/usr/bin/tar', ['-xOf', archive, 'package/bin/opencode'], {
        stdio: ['ignore', file.fd, 'ignore'], signal,
      });
      child.once('error', reject);
      child.once('close', (status) => {
        if (status === 0) { resolve(); }
        else { reject(new Error('The verified OpenCode package could not be extracted.')); }
      });
    });
    if ((await file.stat()).size !== OPEN_CODE_BINARY_SIZE) { throw new Error('The OpenCode executable has an unexpected size.'); }
  } finally {
    await file.close();
  }
}

export async function installPrivateOpenCode(profileDirectory: string, signal: AbortSignal) {
  if (!supportsPrivateProviderInstall()) { throw new Error('A private OpenCode package is unavailable for this platform.'); }
  const bin = bbProviderToolsPath(profileDirectory);
  const directory = dirname(bin);
  await privateDirectory(directory);
  await privateDirectory(bin);
  const work = await mkdtemp(join(directory, 'opencode-install-'));
  try {
    const archive = join(work, 'opencode.tgz');
    const target = join(work, 'opencode');
    await downloadArchive(archive, OPEN_CODE, signal);
    await extractExecutable(archive, target, signal);
    // The npm artifact’s embedded signature does not verify on macOS. Sign
    // only the executable extracted from the pinned, SHA-512-verified archive.
    await run('/usr/bin/codesign', ['--force', '--sign', '-', target], { signal, timeout: 15_000 });
    await run('/usr/bin/codesign', ['--verify', '--strict', target], { signal, timeout: 15_000 });
    signal.throwIfAborted();
    await rename(target, join(bin, 'opencode'));
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}


export async function installPrivateCodex(profileDirectory: string, signal: AbortSignal) {
  if (!supportsPrivateProviderInstall()) { throw new Error('A private Codex package is unavailable for this platform.'); }
  const bin = bbProviderToolsPath(profileDirectory);
  const directory = dirname(bin);
  await privateDirectory(directory);
  await privateDirectory(bin);
  const work = await mkdtemp(join(directory, 'codex-'));
  let published = false;
  try {
    const archive = join(work, 'codex.tgz');
    const vendor = join(work, 'vendor');
    await mkdir(vendor, { mode: 0o700 });
    await downloadArchive(archive, CODEX, signal);
    await run('/usr/bin/tar', ['-xf', archive, '-C', vendor, '--strip-components', '3', CODEX_VENDOR], {
      signal, timeout: 30_000,
    });
    await rm(archive);
    const executable = join(vendor, 'bin', 'codex');
    await run('/usr/bin/codesign', ['--verify', '--strict', executable], { signal, timeout: 15_000 });
    const pending = join(work, 'publish-codex');
    await symlink(executable, pending);
    signal.throwIfAborted();
    await rename(pending, join(bin, 'codex'));
    published = true;
  } finally {
    if (!published) { await rm(work, { recursive: true, force: true }); }
  }
}
