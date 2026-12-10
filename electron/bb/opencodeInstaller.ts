import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, open, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { bbProviderToolsPath } from '../bbRuntime';

export const OPEN_CODE_VERSION = '2.4.5';
const TARBALL = `https://registry.npmjs.org/@opencode/cli-darwin-arm64/-/cli-darwin-arm64-${OPEN_CODE_VERSION}.tgz`;
const INTEGRITY = 'cmA4auFTAzS6XkN5An08OChETyUbUN9GJsPoEbWczwvMWCyykkJkWyZMxH0OAlWdMie8Ct51ZDn6Z5sn0xSNIA==';
const ARCHIVE_BYTES = 117_366_346;
const BINARY_BYTES = 235_846_720;
const MAX_DOWNLOAD_MS = 180_000;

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

async function downloadArchive(target: string, signal: AbortSignal) {
  const response = await fetch(TARBALL, { redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(MAX_DOWNLOAD_MS)]) });
  if (!response.ok || response.body === null) { throw new Error('The official OpenCode package is unavailable.'); }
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
      if (total > ARCHIVE_BYTES) { throw new Error('The official OpenCode package has an unexpected size.'); }
      hash.update(bytes);
      await file.writeFile(bytes);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    await file.close();
  }
  if (total !== ARCHIVE_BYTES || hash.digest('base64') !== INTEGRITY) {
    throw new Error('The official OpenCode package failed integrity verification.');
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
    if ((await file.stat()).size !== BINARY_BYTES) { throw new Error('The OpenCode executable has an unexpected size.'); }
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
    await downloadArchive(archive, signal);
    await extractExecutable(archive, target, signal);
    signal.throwIfAborted();
    await rename(target, join(bin, 'opencode'));
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
