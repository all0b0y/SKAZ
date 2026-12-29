// @vitest-environment node
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { newerThan } from '../scripts/min-macos.mjs';

const root = resolve(__dirname, '..');
const read = (path: string) => readFileSync(join(root, path), 'utf8');
const ARM = 0x01_00_00_0c, INTEL = 0x01_00_00_07, MACOS = 1, IOS = 2;

let dir = '';
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'skaz-min-macos-')); });
afterEach(() => { rmSync(dir, { force: true, recursive: true }); });

const words = (...values: Array<number>) => {
  const bytes = Buffer.alloc(values.length * 4);
  values.forEach((value, index) => bytes.writeUInt32LE(value, index * 4));
  return bytes;
};
const packed = (version: string) => {
  const [major = 0, minor = 0] = version.split('.').map(Number);
  return major * 0x1_00_00 + minor * 0x1_00;
};
/** A Mach-O header with a segment-like command in front of the one that names the system. */
function binary(version: string, { cpu = ARM, old = false, platform = MACOS } = {}) {
  const named = old ? words(0x24, 16, packed(version), 0) : words(0x32, 24, platform, packed(version), 0, 0);
  const commands = Buffer.concat([words(0x1b, 24, 1, 2, 3, 4), named]);
  return Buffer.concat([words(0xfe_ed_fa_cf, cpu, 0, 6, 2, commands.length, 0, 0), commands]);
}
function universal(...slices: Array<[number, Buffer]>) {
  const head = Buffer.alloc(4096);
  head.writeUInt32BE(0xca_fe_ba_be, 0);
  head.writeUInt32BE(slices.length, 4);
  let offset = head.length;
  slices.forEach(([cpu, slice], index) => {
    head.writeUInt32BE(cpu, 8 + index * 20);
    head.writeUInt32BE(offset, 16 + index * 20);
    head.writeUInt32BE(slice.length, 20 + index * 20);
    offset += slice.length;
  });
  return Buffer.concat([head, ...slices.map(([, slice]) => slice)]);
}
function put(path: string, bytes: Buffer | string) {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), bytes);
}

describe('files built for a newer macOS than SKAZ promises', () => {
  it('names each of them with the system it needs, in order', () => {
    put('Resources/tools/ffmpeg', binary('26.0'));
    put('Resources/backend/_re2.so', binary('15.0'));
    put('Resources/backend/late.dylib', binary('14.2'));
    put('Resources/backend/av.so', binary('14.0'));
    put('MacOS/SKAZ', binary('13.0'));
    expect(newerThan(dir, '14.0')).toEqual([
      'Resources/backend/_re2.so needs macOS 15.0',
      'Resources/backend/late.dylib needs macOS 14.2',
      'Resources/tools/ffmpeg needs macOS 26.0',
    ]);
  });

  it('reads the Apple silicon part of a universal file and the older way of naming the system', () => {
    put('universal', universal([INTEL, binary('10.13', { cpu: INTEL })], [ARM, binary('15.0')]));
    put('intel-part-only', universal([INTEL, binary('26.0', { cpu: INTEL })], [ARM, binary('11.0')]));
    put('older', binary('15.4', { old: true }));
    expect(newerThan(dir, '14.0')).toEqual(['older needs macOS 15.4', 'universal needs macOS 15.0']);
  });

  it('passes over what never runs on this Mac: Intel, iOS, links, short files and other formats', () => {
    put('intel', binary('26.0', { cpu: INTEL }));
    put('ios', binary('26.0', { platform: IOS }));
    put('Some.class', Buffer.from('cafebabe00000041', 'hex'));
    put('empty', '');
    put('cut', binary('26.0').subarray(0, 20));
    put('notes.txt', 'plain text');
    symlinkSync(join(root, 'package.json'), join(dir, 'link'));
    symlinkSync(join(dir, 'gone'), join(dir, 'broken'));
    expect(newerThan(dir, '14.0')).toEqual([]);
  });
});

/** electron-builder loads the hook with Node, so this does too; the answer is the reason it stopped. */
const hook = () => spawnSync(process.execPath, ['-e', `
  require('./scripts/sign-mac.cjs').default({
    appOutDir: process.argv[1], arch: 3, electronPlatformName: 'darwin',
    packager: {
      appInfo: { productFilename: 'SKAZ' },
      helper: { buildSignOptions: () => { throw new Error('signing began'); } },
      platformSpecificBuildOptions: { minimumSystemVersion: '14.0' },
    },
  }).catch(error => { process.stdout.write(error.message); });`, dir], { cwd: root, encoding: 'utf8' }).stdout;

describe('the macOS SKAZ promises', () => {
  const declared = /^ {2}minimumSystemVersion: '(\d+)\.0'$/m.exec(read('electron-builder.yml'))?.[1];

  it('is written into the app and used by the build', () => {
    expect(declared).toBe('14');
    const scripts = read('package.json');
    expect(scripts).toContain(`"build:python": "MACOSX_DEPLOYMENT_TARGET=${declared}.0 uv sync `);
    expect(scripts).toMatch(/"dist:mac": ".*build:python && .*build:backend/);
  });

  it('stops the build before signing when a file needs a newer system', () => {
    put('SKAZ.app/Contents/Resources/ffmpeg', binary('26.0'));
    expect(hook()).toContain('Contents/Resources/ffmpeg needs macOS 26.0');
    put('SKAZ.app/Contents/Resources/ffmpeg', binary('14.0'));
    expect(hook()).toContain('signing began');
  });

  it.each(['README.md', 'docs/i18n/README.de.md', 'docs/i18n/README.es.md', 'docs/i18n/README.ru.md', 'docs/i18n/README.zh-CN.md'])('is the one %s names', path => {
    expect(/Apple Silicon[,，] ?macOS (\d+)/.exec(read(path))?.[1]).toBe(declared);
  });

  // The installer runs for real, up to its first request; the system it asks about is a stand-in.
  it.each([['13.7.8', false], ['14.0', true], ['26.1', true]])('lets the installer go on with macOS %s: %s', (version, goes) => {
    for (const [name, body] of [
      ['uname', '[ "$1" = -m ] && echo arm64 || echo Darwin'], ['sw_vers', `echo ${version}`], ['curl', 'exit 7'],
    ] as const) {
      put(`bin/${name}`, `#!/bin/sh\n${body}\n`);
      chmodSync(join(dir, 'bin', name), 0o755);
    }
    const run = spawnSync('/bin/bash', [join(root, 'install.sh')], {
      encoding: 'utf8', env: { HOME: dir, PATH: `${join(dir, 'bin')}:/usr/bin:/bin`, SKAZ_INSTALL_DIR: dir },
    });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain(goes ? 'could not reach github.com' : `SKAZ needs macOS ${declared} or later; this Mac has macOS ${version}.`);
  });
});
